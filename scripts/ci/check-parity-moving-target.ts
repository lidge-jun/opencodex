#!/usr/bin/env bun
/**
 * bun scripts/ci/check-parity-moving-target.ts --base <commit> [--head <commit>] [--json]
 *
 * Run this and its dependencies from the trusted base checkout. The proposed merge
 * is Git data only. In particular, never import its schemas or load its tsconfig.
 */
import { execFileSync } from "node:child_process";
import { z } from "zod";
import type ts from "../../gui/node_modules/typescript";
import {
  caseSchema, idSchema, isLedgerEntryExpired, ledgerEntrySchema, parseStrictJson, uniqueList, vectorSchema,
  type LedgerEntry, type ParityCase,
} from "../../native/ocx-e2e/schema";

const HARNESS = "native/ocx-e2e/";
const MANIFEST = HARNESS + "frozen-areas.json";
const CASES = HARNESS + "cases/";
const LEDGER = HARNESS + "ledger/";
const VECTORS = HARNESS + "vectors/";
const PATHS = ["tsPaths", "rustPaths", "casePaths"] as const;

// Restrict the pattern language before invoking the glob matcher. A double star
// spans directories only when it occupies an entire segment.
function patterns(prefix: RegExp) {
  return uniqueList(z.string().max(512).regex(prefix).refine(path =>
    path.split("/").every(part => part !== "." && part !== ".." && /^[a-zA-Z0-9_.*-]+$/.test(part)
      && (part === "**" || !part.includes("**"))), "invalid repository glob"));
}

const manifestSchema = z.strictObject({
  v: z.literal(1),
  areas: z.array(z.strictObject({
    id: idSchema,
    frozenAt: z.string().regex(/^[0-9a-f]{40}$/),
    tsPaths: patterns(/^src\//),
    rustPaths: patterns(/^native\/[^/]+\/src\//),
    casePaths: patterns(/^native\/ocx-e2e\/cases\//),
    phase: z.string().regex(/^\d+[a-z]?$/),
  })).refine(areas => new Set(areas.map(area => area.id.toLowerCase())).size === areas.length, "duplicate area id"),
});

function json(bytes: Uint8Array): unknown {
  const parsed = parseStrictJson(bytes);
  return parsed.issues.length ? undefined : parsed.value;
}

export function parseManifest(bytes: Uint8Array) {
  const result = manifestSchema.safeParse(json(bytes));
  if (!result.success) {
    const field = result.error.issues[0].path.join(".");
    throw new Error("Invalid " + MANIFEST + (field ? " at " + field : ""));
  }
  return result.data;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function git(...args: string[]): Buffer {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
}

function commit(ref: string): string {
  const id = utf8.decode(git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}")).trim();
  if (!/^[0-9a-f]{40}$/.test(id)) throw new Error("Expected one Git commit");
  return id;
}

function fields(...args: string[]) {
  const parts = utf8.decode(git(...args)).split("\0");
  if (parts.pop() !== "") throw new Error("Unterminated Git output");
  return parts;
}

interface Change { status: string; path: string; before: string }
function changes(base: string, head: string): Change[] {
  const parts = fields("diff", "--name-status", "-z", "-M100%", "--no-relative",
    "--ignore-submodules=none", base, head, "--");
  const result: Change[] = [];
  for (let i = 0; i < parts.length;) {
    const status = parts[i++];
    const before = parts[i++];
    const path = status === "R100" ? parts[i++] : before;
    if (!before || !path || !/^(?:[AMDT]|R100)$/.test(status)) throw new Error("Unexpected Git change");
    result.push({ status, path, before });
  }
  return result;
}

/** Index only regular blobs, so neither symlinks nor gitlinks can stand in for evidence. */
function tree(ref: string, paths: string[] = []) {
  const files = new Map<string, string>();
  let regularSuite = true;
  for (const row of fields("ls-tree", "-rz", "--full-tree", ref, "--", ...paths)) {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/s.exec(row);
    if (match) files.set(match[3], match[2]);
    else {
      const path = row.slice(row.indexOf("\t") + 1);
      if ([CASES, VECTORS, LEDGER].some(dir => path.startsWith(dir) || path === dir.slice(0, -1))) regularSuite = false;
    }
  }
  return { files, ref, regularSuite };
}
type Tree = ReturnType<typeof tree>;

function read(tree: Tree, path: string) {
  const id = tree.files.get(path);
  if (!id) throw new Error("Missing regular file " + JSON.stringify(path));
  return git("cat-file", "blob", id);
}

// The root TypeScript 7 package lacks the classic compiler API. Like the i18n
// checker, use the compiler pinned by the GUI lockfile. Load it only for a proof.
function fingerprint(path: string, text: string, moved: boolean): string | undefined {
  const ts: typeof import("../../gui/node_modules/typescript") = require("../../gui/node_modules/typescript");
  if (!/\.ts$/.test(path) || path.endsWith(".d.ts") || /@(?:jsx|bun|ts-)|[#@]__PURE__|^#!|^\s*\/\/\//im.test(text)) return;
  const file = ts.createSourceFile("proof.ts", text, ts.ScriptTarget.Latest, true);
  if ((file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) return;

  // Compare the parse tree, including statement boundaries (ASI), value-bearing
  // modifiers, operators and leaf spellings. An extends clause has a runtime
  // expression even though TypeScript also classifies it as a type node.
  const shape: (number | string)[] = [];
  let unsafe = false;
  function unsafeImport(node: ts.ImportDeclaration) {
    const clause = node.importClause;
    if (!clause) return true;
    if (clause.isTypeOnly) return false;
    const bindings = clause.namedBindings;
    return moved || (!clause.name && bindings && ts.isNamedImports(bindings)
      && bindings.elements.every(element => element.isTypeOnly));
  }
  function dependsOnPath(node: ts.Node) {
    if (ts.isIdentifier(node) && (node.text === "Bun" || node.text === "process")) {
      const access = node.parent;
      const property = ts.isPropertyAccessExpression(access) && access.expression === node ? access.name.text
        : ts.isElementAccessExpression(access) && ts.isStringLiteralLike(access.argumentExpression)
          ? access.argumentExpression.text : undefined;
      // An alias or computed access could read the entrypoint too.
      if (!property) return true;
      if (node.text === "Bun") return property === "main";
      if (property === "argv") {
        const index = access.parent;
        return !ts.isElementAccessExpression(index) || !ts.isNumericLiteral(index.argumentExpression)
          || Number(index.argumentExpression.text) === 1;
      }
    }
    return ts.isExportDeclaration(node) && node.moduleSpecifier
      || ts.isMetaProperty(node) || node.kind === ts.SyntaxKind.ImportKeyword
      || ts.isIdentifier(node) && ["__dirname", "__filename", "require"].includes(node.text);
  }
  function visit(node: ts.Node) {
    if (ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) || ts.isDecorator(node)
      || ts.isImportEqualsDeclaration(node) || ts.isExportAssignment(node) && node.isExportEquals
      || ts.isParameterPropertyDeclaration(node, node.parent)
      || ts.isImportDeclaration(node) && unsafeImport(node)
      || moved && dependsOnPath(node)) {
      unsafe = true;
      return;
    }
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isTypeParameterDeclaration(node)
      || ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)
      || ts.isImportDeclaration(node) && node.importClause?.isTypeOnly
      || ts.isExportDeclaration(node) && node.isTypeOnly) return;
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)
      || ts.isNonNullExpression(node)) {
      visit(node.expression);
      return;
    }
    shape.push(node.kind);
    if (ts.isToken(node)) shape.push(node.getText(file));
    ts.forEachChild(node, visit);
    shape.push(-1);
  }
  visit(file);
  if (unsafe) return;
  const emit = ts.transpileModule(text, {
    fileName: "proof.ts", reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
      removeComments: true, verbatimModuleSyntax: true,
    },
  });
  if (emit.diagnostics?.length) return;
  return JSON.stringify([shape, emit.outputText]);
}

export function equivalent(before: string, left: string, path: string, right: string): boolean {
  const a = fingerprint(before, left, before !== path);
  return a !== undefined && a === fingerprint(path, right, before !== path);
}

function callers(tree: Tree, patterns: string[], paths: string[] = []) {
  try {
    const hits = fields("grep", "--no-textconv", "--text", "-ilzE",
      ...patterns.flatMap(pattern => ["-e", pattern]), tree.ref, "--", ...paths);
    return hits.map(hit => {
      if (!hit.startsWith(tree.ref + ":")) throw new Error("Unexpected Git grep result");
      return hit.slice(tree.ref.length + 1);
    });
  } catch (error) {
    // git grep reports no matches as exit 1.
    if (error instanceof Error && "status" in error && error.status === 1) return [];
    throw error;
  }
}

// Scan launchers outside the source tree too. A variable directory can still
// name a fixed script, but a computed basename must not be treated as unrelated.
function computedEntrypoint(text: string) {
  const commands = /(?:^|\s)(?:bun|node|tsx|deno)\s+(?:run\s+)?(?:--?\S+\s+)*([^\s;|&]+)/gm;
  for (const match of text.matchAll(commands)) {
    let word = match[1].replace(/["'\\]/g, "");
    if (!/[$`]/.test(word)) continue;
    if (/^\$[a-z_][a-z0-9_]*$/i.test(word)) {
      const variable = word.slice(1);
      const assignments = [...text.matchAll(new RegExp("^\\s*" + variable + "=(\\S+)", "gm"))];
      if (assignments.length !== 1) return true;
      word = assignments[0][1].replace(/["'\\]/g, "");
    }
    // Literal script names (including assigned paths) have already been
    // compared with both moved names in the tree-wide path scan.
    if (!/\/[a-z0-9_.-]+\.[cm]?[jt]sx?$/i.test(word)) return true;
  }
  return false;
}

// Check literal paths in all tracked files, including command lines in shell,
// YAML and package scripts. Shell quoting can split a name into adjacent words.
function unreferenced(tree: Tree, path: string, other: string): boolean {
  const stems = [path, other].map(name => name.split("/").at(-1)!.replace(/\.ts$/, "").toLowerCase());
  if (stems.some(stem => !/^[a-z0-9_-]+$/.test(stem) || stem === "index")) return false;
  const quote = String.raw`['"\\]*`;
  const names = stems.map(stem => stem.split("").join(quote)).join("|");
  const prefix = String.raw`[/\\]` + quote;
  const mentions = callers(tree, [
    prefix + "(" + names + ")([^a-z0-9_-]|$)",
    "(" + names + ")" + quote + "[.][cm]?[jt]sx?",
  ]);
  if (mentions.some(hit => hit !== path)) return false;

  // A computed relative path can start in the same directory or an ancestor.
  // Also inspect callers elsewhere that address the directory by name.
  const directories = [path, other].map(name => name.slice(0, name.lastIndexOf("/")));
  if (!directories.every(dir => /^src(\/[a-z0-9_-]+)*$/i.test(dir))) return false;
  const local = new Set<string>();
  for (const directory of directories) {
    const parts = directory.split("/");
    while (parts.length) {
      local.add(":(glob)" + parts.join("/") + "/*");
      parts.pop();
    }
  }
  const possible = new Set(callers(tree, ["import|require|glob|eval|bun|node|tsx|spawn|exec|fork|\\\\"], [...local]));
  const directoryNames = directories.map(dir => dir.split("/").at(-1)!);
  for (const hit of callers(tree, directoryNames.map(name => "(^|/)" + name + "/"))) possible.add(hit);
  const launches = callers(tree, ["(^|[[:space:]])(bun|node|tsx|deno)[[:space:]].*[$`]"]);
  for (const hit of launches) if (!/\.[cm]?[jt]sx?$/.test(hit)) possible.add(hit);
  for (const caller of possible) {
    if (caller === path || /\.(md|mdx|txt|patch|diff)$/i.test(caller)) continue;
    if (!tree.files.has(caller)) return false;
    const text = utf8.decode(read(tree, caller));
    if (/\.[cm]?[jt]sx?$/.test(caller)) {
      if (!literalLoadsOnly(caller, text, stems)) return false;
    } else if (computedEntrypoint(text)) return false;
  }
  return true;
}

function literalLoadsOnly(path: string, text: string, stems: string[]) {
  const ts: typeof import("../../gui/node_modules/typescript") = require("../../gui/node_modules/typescript");
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  if ((file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length) return false;
  const launchers = new Map(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"].map(name => [name, name]));
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || !/^(?:node:child_process|child_process|bun)$/.test(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const specifier of bindings.elements) {
      const name = specifier.propertyName?.text;
      if (name && launchers.has(name)) launchers.set(specifier.name.text, name);
    }
  }

  // Only direct launches with plain literal words can support a move. A
  // string passed to a shell or interpreter can itself compute a script name.
  const shells = new Set(["sh", "bash", "dash", "zsh", "ksh", "fish", "cmd", "powershell", "pwsh"]);
  function literalWord(word: ts.Expression): boolean {
    if (!ts.isStringLiteralLike(word) || !/^[a-z0-9_./:@+-]+$/i.test(word.text)) return false;
    const name = word.text.split("/").at(-1)!.toLowerCase().replace(/\.exe$/, "");
    return !shells.has(name) && !["-c", "-e", "-p", "--eval", "--print"].includes(name);
  }
  function knownCommand(command: ts.Expression | undefined): boolean {
    return !!command && (literalWord(command) || ts.isPropertyAccessExpression(command)
      && ts.isIdentifier(command.expression) && command.expression.text === "process" && command.name.text === "execPath");
  }

  // Look at the method reference itself so assigning it to a variable or
  // invoking it via call/apply/bind cannot hide a computed entrypoint.
  function uncertainLaunch(node: ts.Node) {
    if (!ts.isIdentifier(node) && !ts.isStringLiteralLike(node)) return false;
    const api = launchers.get(node.text);
    if (!api || ts.isImportSpecifier(node.parent)) return false;
    let target: ts.Node = node;
    if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node
      || ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node) {
      target = node.parent;
    } else if (!ts.isIdentifier(node)) return false;
    const call = target.parent;
    if (!ts.isCallExpression(call) || call.expression !== target) return true;
    const [first, second] = call.arguments;
    if (!first) return true;
    if (api === "exec" || api === "execSync") return !literalWord(first);
    // Bun takes the executable and argv together. Node separates them.
    if (ts.isArrayLiteralExpression(first)) {
      return !knownCommand(first.elements[0]) || !first.elements.slice(1).every(literalWord);
    }
    if (api === "fork" ? !literalWord(first) : !knownCommand(first)) return true;
    return !!second && (!ts.isArrayLiteralExpression(second) || !second.elements.every(literalWord));
  }

  function uncertain(node: ts.Node): boolean {
    if (uncertainLaunch(node)) return true;
    if (ts.isStringLiteralLike(node) && stems.some(stem => node.text.toLowerCase().includes(stem))) return true;
    if (ts.isIdentifier(node) && ["eval", "glob", "Glob"].includes(node.text)) return true;
    if (node.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node) && node.text === "require") {
      const call = node.parent;
      // Check the complete argument expression, including multiline loads.
      if (!ts.isCallExpression(call) || call.expression !== node || call.arguments.length !== 1
        || !ts.isStringLiteralLike(call.arguments[0])) return true;
    }
    return ts.forEachChild(node, uncertain) === true;
  }
  return !uncertain(file);
}

function exempt(change: Change, base: Tree, head: Tree, patterns: string[]): boolean {
  const { path, before, status } = change;
  if (status === "R100") {
    if (!matches(patterns, before) || !matches(patterns, path)
      || !unreferenced(base, before, path) || !unreferenced(head, path, before)) return false;
  } else if (status !== "M") return false;
  return base.files.has(before) && head.files.has(path)
    && equivalent(before, utf8.decode(read(base, before)), path, utf8.decode(read(head, path)));
}

/** Mirror the case loader's content slots, but resolve them in Git, never on the host. */
function referencesExist(value: ParityCase, tree: Tree) {
  const contents = [
    value.home.config, ...Object.values(value.home.files),
    ...Object.values(value.upstreams).flatMap(upstream => upstream.script.flatMap(entry => entry.reply.body)),
    ...value.steps.map(step => step.do === "ws.send" ? step.message
      : step.do === "http" || step.do === "admin" ? step.request.body : undefined),
  ];
  return contents.every(content => !content || !("file" in content) || tree.files.has(HARNESS + content.file));
}

function matches(patterns: string[], path: string) {
  return patterns.some(pattern => new Bun.Glob(pattern).match(path));
}

function caseFile(path: string) {
  return path.startsWith(CASES) && path.endsWith("/case.json");
}

type Area = z.infer<typeof manifestSchema>["areas"][number];
interface PendingCase { path: string; phase: string; case: string; ledger: string }
interface Blocker { area: string | null; phase: string; case: string; ledger: string }

// Follow the trusted integration line, never the proposal's side branches.
// While a case remains pending, its earliest phase for each area is binding,
// even if a later snapshot changes both the manifest and the case metadata.
function outstandingBindings(base: Tree, pending: PendingCase[]) {
  const bindings = new Map<string, { phase: string; areas: Map<string, string> }>();
  const active = new Set(pending.map(item => item.case));
  if (!active.size || ![...base.files.keys()].some(path => path.startsWith(LEDGER))) return bindings;
  if (utf8.decode(git("rev-parse", "--is-shallow-repository")).trim() !== "false") {
    throw new Error("Fetch full history to verify outstanding rust-pending associations");
  }

  // A trailing slash hides a symlink at the suite root from Git. Keep the
  // slash on the directory constants for the prefix checks below.
  const paths = [MANIFEST, CASES, LEDGER].map(path => path.replace(/\/$/, ""));
  const revisions = utf8.decode(git("rev-list", "--first-parent", base.ref, "--", ...paths)).trim();
  const ledgerCases = new Map<string, string[]>();
  const caseInfo = new Map<string, { id: string; phase: string }>();
  for (const ref of revisions.split("\n")) {
    const snapshot = tree(ref, paths);
    if (!snapshot.regularSuite) throw new Error("Invalid parity history at " + ref);
    const stillPending = new Set<string>();
    for (const [path, blob] of snapshot.files) {
      if (!path.startsWith(LEDGER) || !path.endsWith(".json")) continue;
      let ids = ledgerCases.get(blob);
      if (!ids) {
        const result = ledgerEntrySchema.safeParse(json(read(snapshot, path)));
        if (!result.success) throw new Error("Invalid ledger history at " + ref);
        ids = result.data.class === "rust-pending" ? result.data.cases : [];
        ledgerCases.set(blob, ids);
      }
      for (const id of ids) stillPending.add(id);
    }
    // A resolved case can acquire new obligations later, independently.
    for (const id of active) if (!stillPending.has(id)) active.delete(id);
    if (!active.size) break;

    const { areas } = parseManifest(read(snapshot, MANIFEST));
    for (const [path, blob] of snapshot.files) {
      if (!caseFile(path)) continue;
      let info = caseInfo.get(blob);
      if (!info) {
        const result = caseSchema.safeParse(json(read(snapshot, path)));
        if (!result.success) throw new Error("Invalid case history at " + ref);
        info = { id: result.data.id, phase: result.data.covers.phase };
        caseInfo.set(blob, info);
      }
      if (!active.has(info.id)) continue;
      const prior = bindings.get(info.id)?.areas ?? new Map<string, string>();
      for (const area of areas) if (matches(area.casePaths, path)) prior.set(area.id, area.phase);
      bindings.set(info.id, { phase: info.phase, areas: prior });
    }
  }
  return bindings;
}

function matchingAreas(areas: Area[], path: string) {
  return new Map(areas.filter(area => matches(area.casePaths, path)).map(area => [area.id, area.phase]));
}

function phaseBlockers(pending: PendingCase[], base: Tree, frozen: Area[], head: Area[], failures: string[]) {
  const history = outstandingBindings(base, pending);
  const blockers: Blocker[] = [];
  for (const item of pending) {
    const bindings = matchingAreas(head, item.path);
    const original = history.get(item.case);
    const required = original?.areas ?? matchingAreas(frozen, item.path);
    const debt = { case: item.case, ledger: item.ledger };
    for (const [area, phase] of required) {
      if (bindings.get(area) === phase) continue;
      failures.push(`${item.ledger} still blocks ${item.case} in ${area} phase ${phase}. Resolve it before changing that association.`);
      bindings.set(area, phase);
    }
    const casePhase = original?.phase ?? item.phase;
    if (![...bindings.values()].includes(casePhase)) {
      failures.push(`${item.ledger} has no frozen area for the original phase of ${item.case}.`);
      blockers.push({ ...debt, area: null, phase: casePhase });
    }
    for (const [area, phase] of bindings) blockers.push({ ...debt, area, phase });
  }
  return blockers;
}

// Apply PH-04 artifact rules across the proposed suite. The filesystem loader
// cannot be used against an untrusted checkout. Read only regular Git blobs.
function evidence(diff: Change[], base: Tree, head: Tree) {
  if (!head.regularSuite) return;
  const added = new Set(diff.filter(change => change.status === "A").map(change => change.path));
  const oldIds = new Set<string>();
  for (const path of base.files.keys()) {
    if (!caseFile(path)) continue;
    const result = caseSchema.safeParse(json(read(base, path)));
    if (!result.success) throw new Error("Invalid base case " + JSON.stringify(path));
    oldIds.add(result.data.id);
  }

  const ids = new Set<string>();
  const cases = new Map<string, { path: string; value: ParityCase }>();
  const fresh = new Map<string, ParityCase>();
  const ledger = new Map<string, LedgerEntry>();
  for (const path of head.files.keys()) {
    const kind = path.startsWith(CASES) && /\/case\.json$/i.test(path) ? "case"
      : path.startsWith(VECTORS) && /\.json$/i.test(path) ? "vector"
      : path.startsWith(LEDGER) && /\.json$/i.test(path) ? "ledger" : undefined;
    if (!kind) continue;
    if (kind === "case" ? !caseFile(path) : !path.endsWith(".json")) return;
    const input = json(read(head, path));
    let key: string;
    if (kind === "case") {
      const result = caseSchema.safeParse(input);
      if (!result.success || !referencesExist(result.data, head)) return;
      const value = result.data;
      key = value.id;
      cases.set(key, { path, value });
      // A copied case, or one moved while editing it, still has its old ID.
      if (added.has(path) && !oldIds.has(key) && value.targets.ts === "supported"
        && value.targets.rust !== "not-applicable" && path.split("/").length === 6
        && path.endsWith("/" + key + "/case.json")) fresh.set(path, value);
    } else if (kind === "vector") {
      const result = vectorSchema.safeParse(input);
      if (!result.success) return;
      key = result.data.id;
    } else {
      const result = ledgerEntrySchema.safeParse(input);
      if (!result.success) return;
      key = result.data.id.toLowerCase();
      ledger.set(path, result.data);
    }
    if (ids.has(key)) return;
    ids.add(key);
  }

  const now = new Date();
  const pending: PendingCase[] = [];
  const newWaivers = new Set<string>();
  const covered = new Set<string>();
  for (const [path, entry] of ledger) {
    if (Date.parse(entry.openedAt) > now.getTime() + 14 * 3_600_000) return;
    for (const id of entry.cases) {
      const scenario = cases.get(id);
      const location = id + entry.where;
      if (covered.has(location) || !scenario || scenario.value.targets.ts === "not-applicable"
        || scenario.value.targets.rust === "not-applicable") return;
      covered.add(location);
      if (entry.class !== "rust-pending") continue;
      // Outstanding debt belongs to the proposed tree. Only a new ledger file
      // can excuse a fresh case in this diff, and expiry is checked per area.
      pending.push({
        path: scenario.path,
        phase: scenario.value.covers.phase, case: id, ledger: entry.id,
      });
      if (added.has(path) && path === LEDGER + entry.id + ".json"
        && entry.openedAt <= now.toISOString().slice(0, 10)) newWaivers.add(id);
    }
  }
  function expired(phase: string) {
    return [...ledger.values()].some(entry => isLedgerEntryExpired(entry, { now, currentPhase: "phase-" + phase }));
  }
  return { fresh, newWaivers, pending, expired };
}

function evaluate(baseRef: string, headRef: string) {
  const base = commit(baseRef);
  const head = commit(headRef);
  if (utf8.decode(git("merge-base", base, head)).trim() !== base) {
    throw new Error("Supply the trusted target tip and its proposed merge");
  }
  const before = tree(base);
  const after = tree(head);
  const frozen = parseManifest(read(before, MANIFEST));
  const proposed = parseManifest(read(after, MANIFEST));
  const diff = changes(base, head);
  const engine = (path: string) => /^(?:src|native\/[^/]+\/src)\//.test(path);
  const mixed = diff.some(change => engine(change.before) || engine(change.path));
  const failures: string[] = [];
  let blockers: Blocker[] = [];
  let proof: ReturnType<typeof evidence> | null = null;
  if (!after.regularSuite || [...after.files.keys()].some(path => path.startsWith(LEDGER) && /\.json$/i.test(path))) {
    proof = evidence(diff, before, after);
    if (!proof) failures.push("Cannot determine phase blockers from an invalid parity suite.");
    else blockers = phaseBlockers(proof.pending, before, frozen.areas, proposed.areas, failures);
  }
  for (const area of frozen.areas) {
    const next = proposed.areas.find(candidate => candidate.id === area.id);
    if (mixed && (!next || PATHS.some(key => area[key].some(path => !next[key].includes(path))))) {
      failures.push(area.id + " removes a freeze alongside engine changes. Split the oracle edit into its own PR.");
    }

    const touched = diff.filter(change => (matches(area.tsPaths, change.before) || matches(area.tsPaths, change.path))
      && !exempt(change, before, after, area.tsPaths));
    if (!touched.length) continue;

    if (proof === null) proof = evidence(diff, before, after);
    if (!proof || proof.expired(area.phase)) {
      failures.push(area.id + " needs a valid parity suite. Check case references, artifact IDs and ledger dates.");
      continue;
    }
    const rust = diff.some(change => change.path.endsWith(".rs") && matches(area.rustPaths, change.path)
      && after.files.has(change.path) && before.files.get(change.before) !== after.files.get(change.path));
    const { fresh, newWaivers } = proof;
    const covered = [...fresh].some(([path, scenario]) => matches(area.casePaths, path)
      && (newWaivers.has(scenario.id) || (rust && scenario.targets.rust === "supported")));
    if (!covered) {
      const paths = touched.map(change => change.status === "D" ? change.before : change.path);
      failures.push(area.id + " " + JSON.stringify(paths)
        + " needs a new matching case with both engines supported and a Rust change, or a dated rust-pending entry for the new case.");
    }
  }
  return { base, head, failures, blocksPhaseExit: blockers.length > 0, blockers };
}

function check(args: string[]): number {
  const asJson = args.includes("--json");
  try {
    const flags = args.filter(arg => arg !== "--json");
    const [baseFlag, base, headFlag, head = "HEAD"] = flags;
    if (args.length - flags.length > 1 || baseFlag !== "--base"
      || !(flags.length === 2 || flags.length === 4 && headFlag === "--head")
      || !base || base.startsWith("-") || !head || head.startsWith("-")) {
      throw new Error("usage: check-parity-moving-target.ts --base <commit> [--head <commit>] [--json]");
    }
    const result = evaluate(base, head);
    if (asJson) console.log(JSON.stringify(result));
    else {
      console.log("Parity moving target: " + (result.failures.length ? "FAIL" : "PASS"));
      for (const failure of result.failures) console.error(failure);
      for (const item of result.blockers) {
        const phase = item.area === null ? JSON.stringify(item.phase) : item.phase;
        console.log((item.area ?? "(unassigned)") + " " + item.case + " rust-pending " + item.ledger + " blocks phase exit " + phase);
      }
    }
    return result.failures.length ? 1 : 0;
  } catch (error) {
    const message = error instanceof Error && !("cmd" in error) ? error.message : "Git comparison failed";
    if (asJson) console.log(JSON.stringify({ error: message }));
    else console.error("Cannot check parity moving target:", message);
    return 2;
  }
}

if (typeof import.meta.main !== "boolean") throw new Error("Parity moving target requires Bun with import.meta.main");
if (import.meta.main) process.exitCode = check(process.argv.slice(2));
