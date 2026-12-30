import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { loadTypeScript, normalizeRel, type TsModule, type TsNode } from "./i18n-layout";

/**
 * A catalog can spread a wrapper such as shellV2Copy. Follow only its named tables,
 * without executing helpers. The runtime catalog decides which keys exist. Keep
 * the wrapper for keys whose definitions cannot be inferred from the source.
 */
export function copySourceLookup(root: string, ts = loadTypeScript(root)) {
  type Shape = ReadonlyMap<string, string>;
  type Binding = { declarations?: readonly TsNode[]; getName(): string };
  const empty: Shape = new Map();
  const modules = new Map<string, (name: string) => Shape>();
  const active = new Set<Binding>();
  const resolved = new Map<Binding, Shape>();
  let cycles = 0;
  const base = realpathSync(join(root, "gui/src/i18n"));

  function sources(path: string, name: string): Shape {
    const read = modules.get(path) ?? readModule(path);
    return read(name);
  }

  function readModule(path: string) {
    const file = normalizeRel(root, path);
    // Use TypeScript's binder for lexical scopes, var declarations and binding patterns.
    // No library, module resolution, emitted code or disk access through this host.
    const unit = "/table.ts";
    const source = ts.createSourceFile(unit, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const host = {
      getSourceFile: (name: string) => name === unit ? source : undefined,
      getDefaultLibFileName: () => "", getCurrentDirectory: () => "/",
      getCanonicalFileName: (name: string) => name, useCaseSensitiveFileNames: () => true,
      fileExists: (name: string) => name === unit, readFile: () => undefined,
      getNewLine: () => "\n", writeFile: () => { throw new Error("Unexpected compiler output"); },
    };
    type Program = { getTypeChecker(): {
      getSymbolAtLocation(node: TsNode): Binding | undefined;
      getExportsOfModule(module: Binding): Binding[];
      getExportSpecifierLocalTargetSymbol(node: TsNode): Binding | undefined;
    } };
    const compiler = ts as TsModule & { createProgram(names: string[], options: object, io: typeof host): Program };
    const checker = compiler.createProgram([unit], { noResolve: true, noLib: true, noEmit: true, types: [] }, host).getTypeChecker();
    const symbol = checker.getSymbolAtLocation(source);
    const exported = new Map(symbol ? checker.getExportsOfModule(symbol).map(s => [s.getName(), s]) : []);

    function imported(item: TsNode): Shape {
      const spec = item.parent?.parent?.parent;
      if (!spec || !ts.isImportDeclaration(spec)) return empty;
      const { moduleSpecifier, importClause } = spec as TsNode & { moduleSpecifier: TsNode; importClause?: { isTypeOnly: boolean } };
      const { isTypeOnly, propertyName, name } = item as TsNode & { isTypeOnly: boolean; propertyName?: { text: string }; name: { text: string } };
      if (!ts.isStringLiteral(moduleSpecifier) || importClause?.isTypeOnly || isTypeOnly) return empty;
      const module = moduleSpecifier.text;
      if (!/^\.\.?\//.test(module) || !module.endsWith("-copy")) return empty;
      const target = join(dirname(path), module + ".ts");
      if (!existsSync(target)) return empty;
      const rel = relative(base, realpathSync(target));
      if (isAbsolute(rel) || rel.startsWith("..")) return empty;
      return sources(target, propertyName?.text ?? name.text);
    }

    function resolve(binding: Binding | undefined): Shape {
      if (!binding) return empty;
      const cached = resolved.get(binding);
      if (cached) return cached;
      if (active.has(binding)) {
        cycles++;
        return empty;
      }
      const start = cycles;
      active.add(binding);
      try {
        const values = (binding.declarations ?? []).filter(d => !ts.isVariableDeclaration(d) || d.initializer);
        if (values.length !== 1) return empty;
        const decl = values[0]!;
        let result: Shape;
        if (decl.kind === ts.SyntaxKind.ImportSpecifier) result = imported(decl);
        else if (decl.kind === ts.SyntaxKind.ExportSpecifier) result = resolve(checker.getExportSpecifierLocalTargetSymbol(decl));
        else result = shape(ts.isVariableDeclaration(decl) ? decl.initializer : decl);
        // A dependent that saw a recursive edge must be reconsidered in the next spread.
        if (start === cycles) resolved.set(binding, result);
        return result;
      } finally {
        active.delete(binding);
      }
    }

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

    function objectShape(properties: readonly TsNode[]): Shape {
      const result = new Map<string, string>();
      for (const property of properties) {
        if (ts.isSpreadAssignment(property)) {
          for (const [key, owner] of shape(property.expression)) result.set(key, owner);
        } else if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) {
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

    function shape(node: TsNode | undefined): Shape {
      if (!node) return empty;
      if (ts.isIdentifier(node)) return resolve(checker.getSymbolAtLocation(node));
      if (ts.isObjectLiteralExpression(node)) return objectShape(node.properties);
      if (node.kind === ts.SyntaxKind.FunctionDeclaration || node.kind === ts.SyntaxKind.FunctionExpression
        || node.kind === ts.SyntaxKind.ArrowFunction) {
        const { body } = node as TsNode & { body?: TsNode };
        if (!body || body.kind !== ts.SyntaxKind.Block) return shape(body);
        return alternatives(returnedExpressions(ts, body).map(shape));
      }
      if (ts.isConditionalExpression(node)) {
        return alternatives([shape(node.whenTrue), shape(node.whenFalse)]);
      }
      if (ts.isCallExpression(node)) {
        const fn = node.expression;
        const [first, second] = node.arguments;
        if (ts.isIdentifier(fn)) {
          if (fn.text !== "copyTable" || !first || !ts.isStringLiteralLike(first)) return shape(fn);
          const prefixed = new Map<string, string>();
          for (const [key, owner] of shape(second)) prefixed.set(first.text + "." + key, owner);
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
            return shape(map.expression.arguments[0]);
          }
        }
      }
      if (ts.isParenthesizedExpression(node) || node.kind === ts.SyntaxKind.AsExpression
        || node.kind === ts.SyntaxKind.SatisfiesExpression || node.kind === ts.SyntaxKind.NonNullExpression) {
        return shape((node as TsNode & { expression: TsNode }).expression);
      }
      return empty;
    }
    const read = (name: string) => resolve(exported.get(name));
    modules.set(path, read);
    return read;
  }
  return sources;
}

// Collect only returns of this function. A statement can have several ways out,
// e.g. one branch may break a switch while the other reaches the next case.
function returnedExpressions(ts: TsModule, body: TsNode): TsNode[] {
  const next = 1, stop = 2, again = 4;
  const returns: TsNode[] = [];
  const K = ts.SyntaxKind;
  type Block = { statements: readonly TsNode[] };
  function sequence(block: Block) {
    let exits = next;
    for (const statement of block.statements) {
      if (!(exits & next)) break;
      exits = (exits & ~next) | visit(statement);
    }
    return exits;
  }
  function visit(node: TsNode): number {
    switch (node.kind) {
      case K.Block: return sequence(node as TsNode & Block);
      case K.ThrowStatement: return 0;
      case K.BreakStatement: return stop;
      case K.ContinueStatement: return again;
      case K.ReturnStatement: {
        const { expression } = node as TsNode & { expression?: TsNode };
        if (expression) returns.push(expression);
        return 0;
      }
      case K.IfStatement: {
        const { thenStatement, elseStatement } = node as TsNode & { thenStatement: TsNode; elseStatement?: TsNode };
        return visit(thenStatement) | (elseStatement ? visit(elseStatement) : next);
      }
      case K.SwitchStatement: {
        const { clauses } = (node as TsNode & { caseBlock: { clauses: (TsNode & Block)[] } }).caseBlock;
        let exits = clauses.some(c => c.kind === K.DefaultClause) ? 0 : next;
        let tail = next;
        for (const clause of clauses) {
          tail = sequence(clause);
          if (tail & stop) exits |= next;
          exits |= tail & again;
        }
        return exits | (tail & next);
      }
      case K.TryStatement: {
        const { tryBlock, catchClause, finallyBlock } = node as TsNode & {
          tryBlock: TsNode; catchClause?: { block: TsNode }; finallyBlock?: TsNode;
        };
        const start = returns.length;
        const exits = visit(tryBlock) | (catchClause ? visit(catchClause.block) : 0);
        if (!finallyBlock) return exits;
        const count = returns.length - start;
        const last = visit(finallyBlock);
        if (last & next) return (last & ~next) | exits;
        returns.splice(start, count);
        return last;
      }
      case K.ForStatement: case K.ForInStatement: case K.ForOfStatement:
      case K.WhileStatement: case K.DoStatement: {
        const loop = node as TsNode & { statement: TsNode; expression?: TsNode; condition?: TsNode };
        const condition = loop.kind === K.ForStatement ? loop.condition : loop.expression;
        if (condition?.kind === K.FalseKeyword && loop.kind === K.WhileStatement) return next;
        const exits = visit(loop.statement);
        if (exits & stop) return next;
        if (loop.kind === K.DoStatement && !(exits & (next | again))) return 0;
        if (loop.kind === K.ForInStatement || loop.kind === K.ForOfStatement) return next;
        return !condition || condition.kind === K.TrueKeyword ? 0 : next;
      }
      default: return next;
    }
  }
  visit(body);
  return returns;
}
