import { posix } from "node:path";
import type { Class, ModuleExportName, Node, Program, VariableDeclaration } from "oxc-parser";

type Binding = { name: string; from?: string };
type ModuleBindings = { locals: Map<string, Binding>; exports: Map<string, Binding>; stars: string[] };
type Heritage = { file: string; name: string; parent: string; scope: string };

function symbol(node: ModuleExportName): string {
  return node.type === "Identifier" ? node.name : node.value;
}

function moduleId(path: string): string {
  return path.replace(/\.[cm]?[jt]sx?$/, "");
}

function reference(node: Node): string | undefined {
  switch (node.type) {
    case "Identifier": return node.name;
    case "TSAsExpression": case "TSNonNullExpression": case "TSSatisfiesExpression":
    case "TSInstantiationExpression": case "TSTypeAssertion": case "ParenthesizedExpression":
      return reference(node.expression);
    case "MemberExpression": {
      const base = reference(node.object);
      const key = node.property;
      const member = !node.computed && key.type === "Identifier" ? key.name
        : key.type === "Literal" && typeof key.value === "string" ? key.value : undefined;
      return base && member ? base + "." + member : undefined;
    }
  }
}

function bindVariables(bindings: ModuleBindings, declaration: VariableDeclaration, exported: boolean): void {
  function bind(name: string, target?: string): void {
    if (exported) bindings.exports.set(name, { name });
    if (target) bindings.locals.set(name, { name: target });
  }
  for (const { id, init } of declaration.declarations) {
    const target = init ? reference(init) : undefined;
    if (id.type === "Identifier") bind(id.name, target);
    if (id.type !== "ObjectPattern" || !target) continue;
    for (const property of id.properties) {
      if (property.type === "Property" && property.key.type === "Identifier" && property.value.type === "Identifier") {
        bind(property.value.name, target + "." + property.key.name);
      }
    }
  }
}

function moduleBindings(file: string, program: Program): ModuleBindings {
  const bindings: ModuleBindings = { locals: new Map(), exports: new Map(), stars: [] };
  const { locals, exports, stars } = bindings;
  for (const node of program.body) {
    const exported = node.type === "ExportNamedDeclaration";
    const declaration = exported ? node.declaration : node;
    if (exported && declaration?.type === "ClassDeclaration" && declaration.id) {
      exports.set(declaration.id.name, { name: declaration.id.name });
    }
    if (declaration?.type === "VariableDeclaration") bindVariables(bindings, declaration, exported);
    if (node.type === "ExportDefaultDeclaration") {
      const decl = node.declaration;
      const name = decl.type === "ClassDeclaration" || decl.type === "ClassExpression" ? decl.id?.name ?? "default" : reference(decl);
      if (name) exports.set("default", { name });
    }
    if (node.type !== "ImportDeclaration" && node.type !== "ExportAllDeclaration" && !exported) continue;
    const path = node.source?.value;
    if (path && !path.startsWith(".")) continue;
    const from = path ? moduleId(posix.join(posix.dirname(file), path)) : undefined;
    if (node.type === "ExportAllDeclaration") {
      if (node.exported) exports.set(symbol(node.exported), { from, name: "*" });
      else if (from) stars.push(from);
    } else if (node.type === "ImportDeclaration") {
      for (const spec of node.specifiers) {
        const name = spec.type === "ImportSpecifier" ? symbol(spec.imported)
          : spec.type === "ImportNamespaceSpecifier" ? "*" : "default";
        locals.set(spec.local.name, { from, name });
      }
    } else {
      for (const spec of node.specifiers) {
        exports.set(symbol(spec.exported), { from, name: symbol(spec.local) });
      }
    }
  }
  return bindings;
}

export class ClassDepth {
  private readonly classes = new Map<string, Heritage>();
  private readonly modules = new Map<string, ModuleBindings>();

  addModule(path: string, program: Program): void {
    const file = moduleId(path);
    this.modules.set(file, moduleBindings(file, program));
  }

  addClass(path: string, node: Class, owner: Node, scope: string, name: string): void {
    const file = moduleId(path);
    const parent = node.superClass ? reference(node.superClass) ?? "<dynamic>" : "";
    const record = { file, name: path + "::" + scope + name, scope, parent };
    this.classes.set(file + "::" + scope + name, record);
    if (owner.type === "VariableDeclarator" && owner.id.type === "Identifier") {
      this.classes.set(file + "::" + scope + owner.id.name, record);
    }
  }

  private resolve(file: string, name: string, space: "locals" | "exports" = "locals", seen = new Set<string>()): Heritage | undefined {
    if (!this.modules.has(file)) file += "/index";
    const bindings = this.modules.get(file);
    if (!bindings) return;
    const prefix = space + ":" + file + "::";
    const key = prefix + name;
    if (seen.has(key)) return;
    seen.add(key);
    if (space === "locals") {
      const local = this.classes.get(file + "::" + name);
      if (local) return local;
    }
    const [first, ...members] = name.split(".");
    const binding = bindings[space].get(first);
    if (binding) {
      const alias = prefix + first;
      if (alias !== key && seen.has(alias)) return;
      seen.add(alias);
      const target = binding.name === "*" ? members : [binding.name, ...members];
      return this.resolve(binding.from ?? file, target.join("."), binding.from ? "exports" : "locals", seen);
    }
    if (space === "locals" || first === "default") return;
    for (const child of bindings.stars) {
      const inherited = this.resolve(child, name, "exports", seen);
      if (inherited) return inherited;
    }
  }

  errors(): string[] {
    const errors: string[] = [];
    for (const start of new Set(this.classes.values())) {
      let current: Heritage | undefined = start;
      const chain = new Set<Heritage>();
      while (current?.parent) {
        if (chain.has(current)) {
          errors.push(start.name + " inheritance cycle");
          break;
        }
        chain.add(current);
        let scope = current.scope;
        while (scope && !this.classes.has(current.file + "::" + scope + current.parent)) {
          scope = scope.slice(0, scope.slice(0, -1).lastIndexOf("/") + 1);
        }
        current = this.resolve(current.file, scope + current.parent);
      }
      if (chain.size > 3) errors.push(start.name + " inheritance depth " + chain.size + " exceeds 3");
    }
    return errors;
  }
}
