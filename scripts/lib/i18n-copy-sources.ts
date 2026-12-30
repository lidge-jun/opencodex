import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { loadTypeScript, normalizeRel, type TsModule, type TsNode } from "./i18n-layout";

/**
 * A catalog can spread a wrapper such as shellV2Copy. Follow only its named tables,
 * without executing helpers. The runtime catalog decides which keys exist. Keep
 * the wrapper for keys whose definitions cannot be inferred from the source.
 */
export function copySourceLookup(root: string, ts = loadTypeScript(root)) {
  type Shape = { owners: ReadonlyMap<string, string>; unknownKeys: boolean };
  type Binding = { declarations?: readonly TsNode[]; getName(): string };
  const empty: Shape = { owners: new Map(), unknownKeys: false };
  const unknownShape: Shape = { owners: empty.owners, unknownKeys: true };
  const modules = new Map<string, (name: string) => Shape>();
  const active = new Map<Binding, number>();
  const cyclic: boolean[] = [];
  const resolved = new Map<Binding, Shape>();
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
      getShorthandAssignmentValueSymbol(node: TsNode): Binding | undefined;
      getExportsOfModule(module: Binding): Binding[];
      getExportSpecifierLocalTargetSymbol(node: TsNode): Binding | undefined;
    } };
    const compiler = ts as TsModule & { createProgram(names: string[], options: object, io: typeof host): Program };
    const checker = compiler.createProgram([unit], { noResolve: true, noLib: true, noEmit: true, types: [] }, host).getTypeChecker();
    const symbol = checker.getSymbolAtLocation(source);
    const exported = new Map(symbol ? checker.getExportsOfModule(symbol).map(s => [s.getName(), s]) : []);
    const written = writtenDeclarations(ts, source, target => {
      const binding = ts.isShorthandPropertyAssignment(target)
        ? checker.getShorthandAssignmentValueSymbol(target) : checker.getSymbolAtLocation(target);
      return binding?.declarations ?? [];
    });

    function imported(item: TsNode): Shape {
      const spec = item.parent?.parent?.parent;
      if (!spec || !ts.isImportDeclaration(spec)) return unknownShape;
      const { moduleSpecifier, importClause } = spec as TsNode & { moduleSpecifier: TsNode; importClause?: { isTypeOnly: boolean } };
      const { isTypeOnly, propertyName, name } = item as TsNode & { isTypeOnly: boolean; propertyName?: { text: string }; name: { text: string } };
      if (!ts.isStringLiteral(moduleSpecifier) || importClause?.isTypeOnly || isTypeOnly) return unknownShape;
      const module = moduleSpecifier.text;
      if (!/^\.\.?\//.test(module) || !module.endsWith("-copy")) return unknownShape;
      const target = join(dirname(path), module + ".ts");
      if (!existsSync(target)) return unknownShape;
      const rel = relative(base, realpathSync(target));
      if (isAbsolute(rel) || rel.startsWith("..")) return unknownShape;
      return sources(target, propertyName?.text ?? name.text);
    }

    function resolve(binding: Binding | undefined): Shape {
      if (!binding) return unknownShape;
      const cached = resolved.get(binding);
      if (cached) return cached;
      const depth = active.get(binding);
      if (depth !== undefined) {
        // Only the frames on this cycle saw a provisional result. Their callers can reuse completed shapes.
        cyclic.fill(true, depth);
        return empty;
      }
      active.set(binding, cyclic.length);
      cyclic.push(false);
      try {
        const values = (binding.declarations ?? []).filter(d => !ts.isVariableDeclaration(d) || d.initializer);
        if (values.length !== 1 || binding.declarations?.some(decl => written.has(decl))) return unknownShape;
        const decl = values[0]!;
        let result: Shape;
        if (decl.kind === ts.SyntaxKind.ImportSpecifier) result = imported(decl);
        else if (decl.kind === ts.SyntaxKind.ExportSpecifier) result = resolve(checker.getExportSpecifierLocalTargetSymbol(decl));
        else result = shape(ts.isVariableDeclaration(decl) ? decl.initializer : decl);
        if (!cyclic.at(-1)) resolved.set(binding, result);
        return result;
      } finally {
        cyclic.pop();
        active.delete(binding);
      }
    }

    // A later spread wins, but mutually exclusive returns have no spread order.
    // When their origins disagree, report this wrapper instead of guessing a child.
    function alternatives(paths: readonly Shape[]): Shape {
      if (paths.length < 2) return paths[0] ?? unknownShape;
      const result = new Map<string, string>();
      const uncertain = paths.filter(path => path.unknownKeys);
      for (const path of paths) for (const [key, owner] of path.owners) {
        const previous = result.get(key);
        result.set(key, previous && previous !== owner ? file : owner);
      }
      for (const key of result.keys()) {
        if (uncertain.some(path => !path.owners.has(key))) result.set(key, file);
      }
      return { owners: result, unknownKeys: uncertain.length > 0 };
    }

    function objectShape(properties: readonly TsNode[]): Shape {
      const result = new Map<string, string>();
      let unknownKeys = false;
      const invalidate = () => {
        unknownKeys = true;
        result.clear();
      };
      for (const property of properties) {
        if (ts.isSpreadAssignment(property)) {
          const spread = shape(property.expression);
          if (spread.unknownKeys) invalidate();
          for (const [key, owner] of spread.owners) result.set(key, owner);
        } else {
          const { name: key } = property as TsNode & { name?: TsNode };
          if (!key) { invalidate(); continue; }
          if (key.kind === ts.SyntaxKind.ComputedPropertyName) {
            const { expression } = key as TsNode & { expression: TsNode };
            if (ts.isStringLiteralLike(expression)) result.set(expression.text, file);
            else invalidate();
          } else if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) {
            result.set(key.text, file);
          }
        }
      }
      return { owners: result, unknownKeys };
    }

    function shape(node: TsNode | undefined): Shape {
      if (!node) return unknownShape;
      if (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return empty;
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
          const rows = shape(second);
          for (const [key, owner] of rows.owners) prefixed.set(first.text + "." + key, owner);
          return { owners: prefixed, unknownKeys: rows.unknownKeys };
        }
        if (ts.isPropertyAccessExpression(fn) && ts.isIdentifier(fn.expression)
          && fn.expression.text === "Object" && fn.name.text === "fromEntries" && first && ts.isCallExpression(first)) {
          // The original tables build a dictionary with Object.entries(rows).map(...).
          const map = first.expression;
          if (!ts.isPropertyAccessExpression(map) || map.name.text !== "map" || !ts.isCallExpression(map.expression)) return unknownShape;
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
      return unknownShape;
    }
    const read = (name: string) => resolve(exported.get(name));
    modules.set(path, read);
    return read;
  }
  return (path: string, name: string) => sources(path, name).owners;
}

// Use declaration identity so a write to a shadowing identifier leaves the outer binding intact.
function writtenDeclarations(ts: TsModule, source: TsNode, declarations: (target: TsNode) => readonly TsNode[]) {
  const K = ts.SyntaxKind;
  const written = new Set<TsNode>();
  const assigned = new Map<TsNode, TsNode[]>();
  const mutations = new Set<TsNode>();
  function target(node: TsNode): void {
    if (ts.isIdentifier(node) || ts.isShorthandPropertyAssignment(node)) {
      for (const decl of declarations(node)) written.add(decl);
      return;
    }
    if (ts.isPropertyAssignment(node)) return target(node.initializer);
    switch (node.kind) {
      case K.PropertyAccessExpression: case K.ElementAccessExpression:
        mutations.add((node as TsNode & { expression: TsNode }).expression);
        break;
      case K.ObjectLiteralExpression: case K.ArrayLiteralExpression:
      case K.VariableDeclarationList: case K.ArrayBindingPattern: case K.ObjectBindingPattern:
        ts.forEachChild(node, target);
        break;
      case K.BindingElement: case K.VariableDeclaration:
        target((node as TsNode & { name: TsNode }).name);
        break;
      case K.BinaryExpression:
        target((node as TsNode & { left: TsNode }).left);
        break;
      case K.SpreadElement: case K.SpreadAssignment: case K.ParenthesizedExpression:
      case K.NonNullExpression: case K.AsExpression: case K.TypeAssertionExpression:
        target((node as TsNode & { expression: TsNode }).expression);
    }
  }
  function visit(node: TsNode): void {
    if (node.kind === K.BinaryExpression) {
      const { left, right, operatorToken } = node as TsNode & { left: TsNode; right: TsNode; operatorToken: TsNode };
      if (operatorToken.kind >= K.FirstAssignment! && operatorToken.kind <= K.LastAssignment!) target(left);
      if (operatorToken.kind === K.EqualsToken && ts.isIdentifier(left)) {
        for (const decl of declarations(left)) {
          const values = assigned.get(decl) ?? [];
          values.push(right);
          assigned.set(decl, values);
        }
      }
    } else if (node.kind === K.DeleteExpression) {
      target((node as TsNode & { expression: TsNode }).expression);
    } else if (ts.isCallExpression(node) && node.arguments[0]) {
      const fn = node.expression;
      if (ts.isPropertyAccessExpression(fn) && ts.isIdentifier(fn.expression)
        && ((fn.expression.text === "Object" && ["assign", "defineProperty", "defineProperties"].includes(fn.name.text))
          || (fn.expression.text === "Reflect" && ["set", "defineProperty", "deleteProperty"].includes(fn.name.text)))) {
        mutations.add(node.arguments[0]);
      }
    } else if (node.kind === K.ForInStatement || node.kind === K.ForOfStatement) {
      target((node as TsNode & { initializer: TsNode }).initializer);
    } else if (node.kind === K.PrefixUnaryExpression || node.kind === K.PostfixUnaryExpression) {
      const { operator, operand } = node as TsNode & { operator: number; operand: TsNode };
      if (operator === K.PlusPlusToken || operator === K.MinusMinusToken) target(operand);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  // Follow aliases after collecting all writes. Set iteration visits each expression once,
  // even if an assignment closes a cycle. Object literals create independent copies.
  for (const expr of mutations) {
    if (ts.isIdentifier(expr)) {
      for (const decl of declarations(expr)) {
        written.add(decl);
        if (ts.isVariableDeclaration(decl) && decl.initializer) mutations.add(decl.initializer);
        for (const value of assigned.get(decl) ?? []) mutations.add(value);
      }
    } else if (ts.isConditionalExpression(expr)) {
      mutations.add(expr.whenTrue);
      mutations.add(expr.whenFalse);
    } else if (ts.isParenthesizedExpression(expr) || expr.kind === K.AsExpression || expr.kind === K.TypeAssertionExpression
      || expr.kind === K.SatisfiesExpression || expr.kind === K.NonNullExpression) {
      mutations.add((expr as TsNode & { expression: TsNode }).expression);
    }
  }
  return written;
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
