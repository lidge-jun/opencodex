import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseSync, visitorKeys, type Comment, type Node } from "oxc-parser";
import { ClassDepth } from "./lib/class-depth";
import { git, sources } from "./lib/quality-sources";

export const BASELINE = "tests/fixtures/function-budget-baseline.json";
const limits = { lines: 200, branches: 40 };
type Metrics = typeof limits;
type Budgets = Record<string, Metrics>;
type Scan = { functions: Budgets; classErrors: string[] };

function oversized(m: Metrics): boolean {
  return m.lines > limits.lines || m.branches > limits.branches;
}

function withoutComments(source: string, comments: Comment[]): string {
  let code = "", index = 0;
  for (const comment of comments) {
    code += source.slice(index, comment.start) + source.slice(comment.start, comment.end).replace(/[^\r\n]/g, " ");
    index = comment.end;
  }
  return code + source.slice(index);
}

function decisions(node: Node): number {
  switch (node.type) {
    case "IfStatement": case "ConditionalExpression": case "LogicalExpression":
    case "ForStatement": case "ForInStatement": case "ForOfStatement":
    case "WhileStatement": case "DoWhileStatement": case "CatchClause":
    case "AssignmentPattern": return 1;
    case "SwitchCase": return node.test ? 1 : 0;
    case "MemberExpression": case "CallExpression": return node.optional ? 1 : 0;
    case "AssignmentExpression": return ["&&=", "||=", "??="].includes(node.operator) ? 1 : 0;
    default: return 0;
  }
}

function binding(parent: Node, node: Node): string {
  switch (parent.type) {
    case "VariableDeclarator": return parent.id.type === "Identifier" ? parent.id.name : "destructure";
    case "AssignmentExpression": {
      const { left } = parent;
      if (left.type === "Identifier") return left.name;
      if (left.type === "MemberExpression" && left.property.type === "Identifier") return left.property.name;
      return "assignment";
    }
    case "MethodDefinition": case "PropertyDefinition": case "Property": {
      const key = parent.key;
      const name = key.type === "Identifier" || key.type === "PrivateIdentifier" ? key.name
        : key.type === "Literal" ? String(key.value) : "computed";
      const kind = "kind" in parent && (parent.kind === "get" || parent.kind === "set") ? parent.kind + " " : "";
      return ("static" in parent && parent.static ? "static " : "") + kind + (key.type === "PrivateIdentifier" ? "#" : "") + name;
    }
    case "CallExpression": case "NewExpression": {
      const callee = parent.callee;
      if (callee === node) return "iife";
      const name = callee.type === "Identifier" ? callee.name
        : callee.type === "MemberExpression" && callee.property.type === "Identifier" ? callee.property.name : "call";
      return name + "[" + parent.arguments.findIndex(arg => arg === node) + "]";
    }
    case "ExportDefaultDeclaration": return "default";
    default: return "anonymous";
  }
}

function measureFile(path: string, source: string, functions: Budgets, classes: ClassDepth): void {
  const parsed = parseSync(path, source, { sourceType: "module", preserveParens: false });
  if (parsed.errors.length) throw new Error(path + ": " + parsed.errors[0].message);
  const code = withoutComments(source, parsed.comments);
  const counts = new Map<string, number>();
  classes.addModule(path, parsed.program);

  function visit(node: Node, parent: Node, scope: string, active?: Metrics): void {
    if (node.type === "ClassExpression" || node.type === "ClassDeclaration") {
      const name = node.id?.name ?? binding(parent, node);
      classes.addClass(path, node, parent, scope, name);
      scope += name + "/";
    } else if ((node.type === "ObjectExpression" || node.type === "CallExpression" || node.type === "NewExpression")
      && (parent.type === "VariableDeclarator" || parent.type === "Property")) {
      scope += binding(parent, node) + "/";
    } else if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
      if (!node.body) return;
      const base = scope + (node.id?.name ?? binding(parent, node));
      const index = (counts.get(base) ?? 0) + 1;
      counts.set(base, index);
      const name = index === 1 ? base : base + "#" + index;
      const { body } = node;
      const brace = body.type === "BlockStatement" ? 1 : 0;
      const lines = code.slice(body.start + brace, body.end - brace).split(/\r\n?|\n|\u2028|\u2029/).filter(line => line.trim()).length;
      active = { lines, branches: 0 };
      const id = path + "::" + name;
      if (functions[id]) throw new Error("Ambiguous function ID " + id);
      functions[id] = active;
      scope = name + "/";
    } else if (active) active.branches += decisions(node);

    for (const key of visitorKeys[node.type]) {
      const child: Node | Node[] | null = Reflect.get(node, key);
      if (Array.isArray(child)) {
        for (const item of child) if (item) visit(item, node, scope, active);
      } else if (child) visit(child, node, scope, active);
    }
  }
  visit(parsed.program, parsed.program, "");
}

export function measure(files: Iterable<[string, string]>): Scan {
  const functions: Budgets = {};
  const classes = new ClassDepth();
  for (const [path, source] of files) measureFile(path, source, functions, classes);
  return { functions, classErrors: classes.errors() };
}

export function scanRepo(root: string): Scan {
  return measure(sources(root, ["src", "gui/src", "scripts"]));
}

export function readBaseline(text: string): Budgets {
  const caps = JSON.parse(text) as Budgets;
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) throw new Error("Invalid function baseline");
  for (const [id, cap] of Object.entries(caps)) {
    if (!cap || !Number.isSafeInteger(cap.lines) || !Number.isSafeInteger(cap.branches)
      || cap.lines < 0 || cap.branches < 0 || !oversized(cap)) throw new Error("Invalid budget for " + id);
  }
  return caps;
}

export function checkBudgets(scan: Scan, caps: Budgets): { errors: string[]; next: Budgets } {
  const errors = [...scan.classErrors];
  const next: Budgets = {};
  for (const [id, m] of Object.entries(scan.functions)) {
    const cap = caps[id] ?? limits;
    if (m.lines > cap.lines || m.branches > cap.branches) {
      errors.push(id + " lines " + m.lines + "/" + cap.lines + ", branches " + m.branches + "/" + cap.branches);
    }
    if (caps[id] && oversized(m)) {
      next[id] = { lines: Math.min(m.lines, cap.lines), branches: Math.min(m.branches, cap.branches) };
    }
  }
  return { errors, next };
}

export function renderBaseline(caps: Budgets): string {
  const rows = Object.keys(caps).sort().map(id => "  " + JSON.stringify(id) + ": " + JSON.stringify(caps[id]));
  return "{\n" + rows.join(",\n") + "\n}\n";
}

function checkHistory(root: string, caps: Budgets, base?: string): string[] {
  const revisions = git(root, "rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ").slice(0, 2);
  if (base) revisions.push(git(root, "rev-parse", "--verify", "--end-of-options", base + "^{commit}").trim());
  const errors: string[] = [];
  for (const ref of new Set(revisions)) {
    // The parent of the adoption commit has no fixture. Shallow checkouts can still verify working edits.
    if (!git(root, "ls-tree", "--name-only", ref, "--", BASELINE)) continue;
    const trusted = readBaseline(git(root, "show", ref + ":" + BASELINE));
    for (const [id, cap] of Object.entries(caps)) {
      const old = trusted[id];
      if (!old || cap.lines > old.lines || cap.branches > old.branches) {
        errors.push(id + " budget added or raised since " + ref.slice(0, 12));
      }
    }
  }
  return errors;
}

export function runBudgets(root: string, args: string[]): number {
  const { values } = parseArgs({ args, options: { update: { type: "boolean" }, base: { type: "string" } } });
  if (values.base === "") throw new Error("--base needs a git ref");
  const path = join(root, BASELINE);
  const caps = readBaseline(readFileSync(path, "utf8"));
  const raised = checkHistory(root, caps, values.base);
  if (raised.length) {
    console.error(raised.join("\n"));
    return 1;
  }
  const scan = scanRepo(root);
  const { errors, next } = checkBudgets(scan, caps);
  if (errors.length) {
    console.error(errors.join("\n"));
    return 1;
  }
  if (values.update) {
    const temp = path + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temp, renderBaseline(next), { flag: "wx" });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  } else if (renderBaseline(caps) !== renderBaseline(next)) {
    console.error("Budgets shrank. Run bun run check:function-budgets --update");
    return 1;
  }
  console.log("Function budgets passed for " + Object.keys(scan.functions).length + " functions, " + Object.keys(next).length + " capped");
  return 0;
}

if (import.meta.main) process.exit(runBudgets(resolve(import.meta.dir, ".."), process.argv.slice(2)));
