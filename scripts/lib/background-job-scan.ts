import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";

export const BACKGROUND_JOB_PHASES = ["13", "14", "15", "16", "blocked"] as const;
export type BackgroundJobPhase = (typeof BACKGROUND_JOB_PHASES)[number];

export const BACKGROUND_JOB_TRIGGERS = [
  "always-on",
  "default-on",
  "opt-in",
  "conditional",
  "one-shot-delayed",
  "per-lease",
] as const;
export type BackgroundJobTrigger = (typeof BACKGROUND_JOB_TRIGGERS)[number];

export interface BackgroundJobEntry {
  readonly name: string;
  readonly phase: BackgroundJobPhase;
  readonly ownerTask: string;
  readonly trigger: BackgroundJobTrigger;
  readonly startSymbols: readonly string[];
  readonly sourceFile: "src/server/background-lifecycle.ts";
  readonly blockerId?: string;
}

export interface BackgroundJobsLedger {
  readonly schemaVersion: 1;
  readonly sourceFile: "src/server/background-lifecycle.ts";
  readonly jobs: readonly BackgroundJobEntry[];
}

interface AstNode {
  type: string;
  start?: number;
  name?: string;
  value?: unknown;
  id?: AstNode | null;
  callee?: AstNode;
  property?: AstNode;
  object?: AstNode;
  left?: AstNode;
  right?: AstNode;
  init?: AstNode | null;
  computed?: boolean;
  [key: string]: unknown;
}

const STARTER_NAME_RE = /^(?:(?:start|register|install|schedule)[A-Z]|create[A-Z]\w*Maintenance$|sync[A-Z]\w*Activation$)/;
const TIMER_CALLEES = new Set(["setInterval", "setTimeout", "setImmediate"]);
const PHASE_SET = new Set<string>(BACKGROUND_JOB_PHASES);
const TRIGGER_SET = new Set<string>(BACKGROUND_JOB_TRIGGERS);
const JOB_NAME_RE = /^[a-z][a-z0-9-]*$/;
const OWNER_TASK_RE = /^P\d+-\d+[a-z]?$/;
const BLOCKER_ID_RE = /^[a-z][a-z0-9-]*$/;

function lineAtOffset(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function collectLocalFunctions(body: readonly AstNode[]): Set<string> {
  const locals = new Set<string>();
  for (const stmt of body) {
    if (stmt.type === "FunctionDeclaration" && stmt.id?.name) {
      locals.add(stmt.id.name);
    }
  }
  return locals;
}

function assignedName(parent: AstNode | null): string | null {
  if (!parent) return null;
  if (parent.type === "AssignmentExpression" && parent.left?.type === "Identifier" && parent.left.name) {
    return parent.left.name;
  }
  if (parent.type === "VariableDeclarator" && parent.id?.type === "Identifier" && parent.id.name) {
    return parent.id.name;
  }
  return null;
}

function memberPropertyName(callee: AstNode): string | null {
  if (callee.type !== "MemberExpression") return null;
  if (!callee.computed && callee.property?.type === "Identifier" && callee.property.name) {
    return callee.property.name;
  }
  if (callee.computed && callee.property?.type === "Literal" && typeof callee.property.value === "string") {
    return callee.property.value;
  }
  return null;
}

function starterSymbolForCall(
  node: AstNode,
  parent: AstNode | null,
  localFunctions: ReadonlySet<string>,
  source: string,
): string | null {
  const callee = node.callee;
  if (!callee) return null;
  const propName = memberPropertyName(callee);
  if (node.type === "NewExpression") {
    const isWorker = (callee.type === "Identifier" && callee.name === "Worker") || propName === "Worker";
    if (!isWorker) return null;
    const target = assignedName(parent);
    return target ? `worker:${target}` : `worker:<anonymous>@L${lineAtOffset(source, node.start ?? 0)}`;
  }
  if (node.type !== "CallExpression") return null;
  if (callee.type === "Identifier" && callee.name) {
    if (TIMER_CALLEES.has(callee.name)) {
      const target = assignedName(parent);
      return target ? `timer:${target}` : `timer:${callee.name}@L${lineAtOffset(source, node.start ?? 0)}`;
    }
    if (STARTER_NAME_RE.test(callee.name) && !localFunctions.has(callee.name)) {
      return callee.name;
    }
    return null;
  }
  if (propName) {
    if (TIMER_CALLEES.has(propName)) {
      const target = assignedName(parent);
      return target ? `timer:${target}` : `timer:${propName}@L${lineAtOffset(source, node.start ?? 0)}`;
    }
    if (callee.object?.type === "Identifier" && callee.object.name === "Bun" && propName === "sleep") {
      return `timer:Bun.sleep@L${lineAtOffset(source, node.start ?? 0)}`;
    }
    if (STARTER_NAME_RE.test(propName)) return propName;
  }
  return null;
}

function walkAst(
  node: unknown,
  parent: AstNode | null,
  visit: (current: AstNode, currentParent: AstNode | null) => void,
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, parent, visit);
    return;
  }
  const astNode = node as AstNode;
  if (typeof astNode.type !== "string") return;
  visit(astNode, parent);
  for (const [key, value] of Object.entries(astNode)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (value && typeof value === "object") walkAst(value, astNode, visit);
  }
}

export function scanBackgroundLifecycleStarters(source: string, filename = "background-lifecycle.ts"): string[] {
  const parsed = parseSync(filename, source);
  if (parsed.errors.length > 0) {
    throw new Error(`failed to parse ${filename}: ${parsed.errors[0]?.message ?? "syntax error"}`);
  }
  const program = parsed.program as unknown as { body: AstNode[] };
  const localFunctions = collectLocalFunctions(program.body);
  const found = new Set<string>();
  walkAst(program, null, (node, parent) => {
    if (node.type !== "CallExpression" && node.type !== "NewExpression") return;
    const symbol = starterSymbolForCall(node, parent, localFunctions, source);
    if (symbol) found.add(symbol);
  });
  return [...found].sort();
}

function validateJobEntry(
  entry: Partial<BackgroundJobEntry>,
  index: number,
  seenNames: Set<string>,
  claimedSymbols: Map<string, string>,
  errors: string[],
): void {
  const label = `jobs[${index}] (${String(entry.name)})`;
  if (typeof entry.name !== "string" || !JOB_NAME_RE.test(entry.name)) {
    errors.push(`${label}: name must be kebab-case`);
  } else if (seenNames.has(entry.name)) {
    errors.push(`${label}: duplicate job name`);
  } else {
    seenNames.add(entry.name);
  }
  if (typeof entry.phase !== "string" || !PHASE_SET.has(entry.phase)) {
    errors.push(`${label}: invalid or missing phase (${String(entry.phase)})`);
  }
  if (typeof entry.ownerTask !== "string" || !OWNER_TASK_RE.test(entry.ownerTask)) {
    errors.push(`${label}: ownerTask must match P<phase>-<num> (${String(entry.ownerTask)})`);
  } else if (typeof entry.phase === "string" && entry.phase !== "blocked" && !entry.ownerTask.startsWith(`P${entry.phase}-`)) {
    errors.push(`${label}: ownerTask "${entry.ownerTask}" does not match phase "${entry.phase}"`);
  }
  if (typeof entry.trigger !== "string" || !TRIGGER_SET.has(entry.trigger)) {
    errors.push(`${label}: invalid or missing trigger (${String(entry.trigger)})`);
  }
  if (entry.sourceFile !== "src/server/background-lifecycle.ts") {
    errors.push(`${label}: sourceFile must be src/server/background-lifecycle.ts`);
  }
  if (entry.phase === "blocked") {
    if (typeof entry.blockerId !== "string" || !BLOCKER_ID_RE.test(entry.blockerId)) {
      errors.push(`${label}: phase="blocked" requires kebab-case blockerId`);
    }
  } else if (entry.blockerId !== undefined) {
    errors.push(`${label}: blockerId is only allowed when phase="blocked"`);
  }
  if (!Array.isArray(entry.startSymbols) || entry.startSymbols.length === 0) {
    errors.push(`${label}: startSymbols must be a non-empty array`);
    return;
  }
  for (const symbol of entry.startSymbols) {
    if (typeof symbol !== "string" || symbol.trim().length === 0) {
      errors.push(`${label}: startSymbols entries must be non-empty strings`);
      continue;
    }
    const existingOwner = claimedSymbols.get(symbol);
    if (existingOwner) {
      errors.push(`${label}: startSymbol "${symbol}" already owned by "${existingOwner}"`);
    } else if (typeof entry.name === "string") {
      claimedSymbols.set(symbol, entry.name);
    }
  }
}

export function validateBackgroundJobsLedger(raw: unknown, lifecycleSource: string): string[] {
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return ["background-jobs ledger must be a JSON object"];
  }
  const ledger = raw as Partial<BackgroundJobsLedger>;
  if (ledger.schemaVersion !== 1) {
    errors.push(`unsupported schemaVersion: ${String(ledger.schemaVersion)}`);
  }
  if (ledger.sourceFile !== "src/server/background-lifecycle.ts") {
    errors.push(`sourceFile must be src/server/background-lifecycle.ts`);
  }
  if (!Array.isArray(ledger.jobs) || ledger.jobs.length === 0) {
    errors.push("jobs must be a non-empty array");
    return errors;
  }
  const seenNames = new Set<string>();
  const claimedSymbols = new Map<string, string>();
  for (let i = 0; i < ledger.jobs.length; i += 1) {
    validateJobEntry(ledger.jobs[i]!, i, seenNames, claimedSymbols, errors);
  }
  const detected = new Set(scanBackgroundLifecycleStarters(lifecycleSource));
  for (const symbol of detected) {
    if (!claimedSymbols.has(symbol)) {
      errors.push(`unowned background job starter in src/server/background-lifecycle.ts: ${symbol}`);
    }
  }
  for (const [symbol, owner] of claimedSymbols) {
    if (!detected.has(symbol)) {
      errors.push(`stale startSymbol "${symbol}" in job "${owner}" not found in src/server/background-lifecycle.ts`);
    }
  }
  return errors;
}

export function validateBackgroundJobsFiles(repoRoot: string): {
  readonly errors: string[];
  readonly detectedStarters: string[];
  readonly ledger: BackgroundJobsLedger;
} {
  const lifecycleSource = readFileSync(join(repoRoot, "src/server/background-lifecycle.ts"), "utf8");
  const ledger = JSON.parse(readFileSync(join(repoRoot, "contracts/background-jobs.json"), "utf8")) as BackgroundJobsLedger;
  return {
    errors: validateBackgroundJobsLedger(ledger, lifecycleSource),
    detectedStarters: scanBackgroundLifecycleStarters(lifecycleSource),
    ledger,
  };
}
