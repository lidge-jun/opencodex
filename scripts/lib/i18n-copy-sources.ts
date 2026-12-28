import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { loadTypeScript, normalizeRel, type TsNode } from "./i18n-layout";

/**
 * A catalog can spread a wrapper such as shellV2Copy. Follow only its named tables,
 * without executing helpers. The runtime catalog decides which keys exist. Keep
 * the wrapper for keys whose definitions cannot be inferred from the source.
 */
export function copySourceLookup(root: string, ts = loadTypeScript(root)) {
  type Shape = ReadonlyMap<string, string>;
  type Scope = Map<string, () => Shape>;
  const empty: Shape = new Map();
  const modules = new Map<string, Scope>();
  const base = realpathSync(join(root, "gui/src/i18n"));

  function sources(path: string, name: string): Shape {
    const scope = modules.get(path) ?? readModule(path);
    return scope.get(name)?.() ?? empty;
  }

  function readModule(path: string): Scope {
    const declarations: Scope = new Map();
    modules.set(path, declarations);
    const file = normalizeRel(root, path);
    const text = readFileSync(path, "utf8");
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

    // Each declaration owns one unprefixed shape in its lexical environment. Nothing
    // runs until a returned expression refers to it. A recursive edge sees no keys.
    function bind(scope: Scope, name: string, resolve: () => Shape): void {
      let cached: Shape | undefined;
      scope.set(name, () => {
        if (cached) return cached;
        cached = empty;
        cached = resolve();
        return cached;
      });
    }
    function declare(statement: TsNode, scope: Scope): void {
      if (statement.kind === ts.SyntaxKind.FunctionDeclaration) {
        const fn = statement as TsNode & { name?: TsNode };
        if (fn.name && ts.isIdentifier(fn.name)) bind(scope, fn.name.text, () => shape(fn, scope));
      }
      if (statement.kind !== ts.SyntaxKind.VariableStatement) return;
      ts.forEachChild(statement, list => {
        if (list.kind !== ts.SyntaxKind.VariableDeclarationList) return;
        ts.forEachChild(list, decl => {
          if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) {
            bind(scope, decl.name.text, () => shape(decl.initializer, scope));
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
        if (item.isTypeOnly) continue;
        const name = item.propertyName?.text ?? item.name.text;
        bind(declarations, item.name.text, () => sources(target, name));
      }
    });

    // A later spread wins, but mutually exclusive returns have no spread order.
    // When their origins disagree, report this wrapper instead of guessing a child.
    function alternatives(paths: readonly Shape[]): Shape {
      if (paths.length < 2) return paths[0] ?? empty;
      const result = new Map<string, string>();
      for (const path of paths) for (const [key, owner] of path) {
        const previous = result.get(key);
        result.set(key, previous && previous !== owner ? file : owner);
      }
      return result;
    }

    function returned(body: TsNode, scope: Scope): Shape {
      const paths: Shape[] = [];
      // True means a path reaches the following statement. A nested function
      // contributes only when its own binding is referenced.
      function fallsThrough(node: TsNode, env: Scope): boolean {
        if (node.kind === ts.SyntaxKind.ReturnStatement) {
          paths.push(shape((node as TsNode & { expression?: TsNode }).expression, env));
          return false;
        }
        if (node.kind === ts.SyntaxKind.ThrowStatement) return false;
        if (node.kind === ts.SyntaxKind.Block) {
          const locals = new Map(env);
          const { statements } = node as TsNode & { statements: TsNode[] };
          for (const statement of statements) declare(statement, locals);
          return statements.every(statement => fallsThrough(statement, locals));
        }
        if (node.kind === ts.SyntaxKind.IfStatement) {
          const { thenStatement, elseStatement } = node as TsNode & { thenStatement: TsNode; elseStatement?: TsNode };
          const yes = fallsThrough(thenStatement, env);
          const no = !elseStatement || fallsThrough(elseStatement, env);
          return yes || no;
        }
        return true;
      }
      fallsThrough(body, scope);
      return alternatives(paths);
    }

    function shape(node: TsNode | undefined, scope: Scope): Shape {
      if (!node) return empty;
      if (ts.isIdentifier(node)) return scope.get(node.text)?.() ?? empty;
      if (ts.isObjectLiteralExpression(node)) {
        const result = new Map<string, string>();
        for (const property of node.properties) {
          if (ts.isSpreadAssignment(property)) {
            for (const [key, owner] of shape(property.expression, scope)) result.set(key, owner);
          } else if (ts.isPropertyAssignment(property)) {
            const key = property.name;
            if (key.kind === ts.SyntaxKind.ComputedPropertyName) {
              const { expression } = key as TsNode & { expression: TsNode };
              if (ts.isStringLiteralLike(expression)) result.set(expression.text, file);
            } else if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) {
              result.set(key.text, file);
            }
          }
        }
        return result;
      }
      if (node.kind === ts.SyntaxKind.FunctionDeclaration || node.kind === ts.SyntaxKind.FunctionExpression
        || node.kind === ts.SyntaxKind.ArrowFunction) {
        const { body, parameters } = node as TsNode & { body?: TsNode; parameters: { name: TsNode }[] };
        const locals = new Map(scope);
        for (const parameter of parameters) {
          if (ts.isIdentifier(parameter.name)) locals.set(parameter.name.text, () => empty);
        }
        return body?.kind === ts.SyntaxKind.Block ? returned(body, locals) : shape(body, locals);
      }
      if (ts.isConditionalExpression(node)) {
        return alternatives([shape(node.whenTrue, scope), shape(node.whenFalse, scope)]);
      }
      if (ts.isCallExpression(node)) {
        const fn = node.expression;
        const [first, second] = node.arguments;
        if (ts.isIdentifier(fn)) {
          if (fn.text !== "copyTable" || !first || !ts.isStringLiteralLike(first)) return shape(fn, scope);
          const prefixed = new Map<string, string>();
          for (const [key, owner] of shape(second, scope)) prefixed.set(first.text + "." + key, owner);
          return prefixed;
        }
        if (ts.isPropertyAccessExpression(fn) && ts.isIdentifier(fn.expression)
          && fn.expression.text === "Object" && fn.name.text === "fromEntries" && first && ts.isCallExpression(first)) {
          // The original tables build a dictionary with Object.entries(rows).map(...).
          const map = first.expression;
          if (!ts.isPropertyAccessExpression(map) || map.name.text !== "map" || !ts.isCallExpression(map.expression)) return empty;
          const entries = map.expression.expression;
          if (ts.isPropertyAccessExpression(entries) && entries.name.text === "entries"
            && ts.isIdentifier(entries.expression) && entries.expression.text === "Object") {
            return shape(map.expression.arguments[0], scope);
          }
        }
      }
      if (ts.isParenthesizedExpression(node) || node.kind === ts.SyntaxKind.AsExpression
        || node.kind === ts.SyntaxKind.SatisfiesExpression || node.kind === ts.SyntaxKind.NonNullExpression) {
        return shape((node as TsNode & { expression: TsNode }).expression, scope);
      }
      return empty;
    }
    return declarations;
  }
  return sources;
}
