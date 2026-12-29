/**
 * Export/import demand-graph scanner over `src/` for `scripts/check-unused-exports.ts`.
 * Resolves module targets, propagates demand from entrypoints, and classifies unused exports.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { resolveReference, type Entrypoints } from "../check-arch";
import { withoutGitRepositoryEnv } from "../git-repository-env";
import { analyzeModule, type ModuleExportsAndImports } from "./unused-exports-parse";

const MODULE_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const SRC_PRODUCER_RE = /^src\/.+\.(?:[cm]?[jt]s|[jt]sx)$/;
const DECLARATION_RE = /\.d\.[cm]?ts$/;
const GENERATED_BANNER_RE = /@generated\b/;

const PROD_CONSUMER_PREFIXES = ["src/", "bin/", "desktop/", "gui/src/", "services/", "scripts/"] as const;
const TEST_CONSUMER_PREFIXES = ["tests/", "gui/tests/"] as const;

export interface UnusedExportsScan {
  producerFiles: number;
  consumerFiles: number;
  totalExports: number;
  deadExports: Record<string, string[]>;
  testOnlyExports: Record<string, string[]>;
}

export interface RepoFileTree {
  paths: ReadonlySet<string>;
  read: (path: string) => string;
}

function isGeneratedSource(source: string): boolean {
  const head = source.split("\n", 8).join("\n");
  return GENERATED_BANNER_RE.test(head);
}

function isProducerPath(path: string): boolean {
  return SRC_PRODUCER_RE.test(path) && !DECLARATION_RE.test(path);
}

function isProdConsumerPath(path: string): boolean {
  if (!MODULE_RE.test(path)) return false;
  if (path.endsWith(".test.ts") || path.endsWith(".test.tsx")) return false;
  return PROD_CONSUMER_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function isTestConsumerPath(path: string): boolean {
  if (!MODULE_RE.test(path)) return false;
  return TEST_CONSUMER_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * Resolves a module reference and maps `.d.mts` back to its sibling `.mjs` when
 * `.ts` imports `./foo.mjs` (or resolves directly to the file in `paths`).
 */
function resolveTarget(from: string, specifier: string, paths: ReadonlySet<string>): string | null {
  const direct = resolveReference(from, specifier, paths);
  if (direct) {
    if (direct.endsWith(".d.mts")) {
      const mjs = direct.slice(0, -6) + ".mjs";
      if (paths.has(mjs)) return mjs;
    }
    if (direct.endsWith(".d.cts")) {
      const cjs = direct.slice(0, -6) + ".cjs";
      if (paths.has(cjs)) return cjs;
    }
    return direct;
  }
  const normalized = posix.normalize(posix.join(posix.dirname(from), specifier.replace(/[?#].*$/, "")));
  if (paths.has(normalized)) return normalized;
  return null;
}

interface Demand {
  all: boolean;
  names: Set<string>;
}

function propagateDemand(
  seedImports: ReadonlyArray<{ target: string; names: ReadonlySet<string>; all: boolean }>,
  entrypointPaths: ReadonlySet<string>,
  resolvedReexports: ReadonlyMap<string, ReadonlyArray<{ exported: string; sourceName: string; target: string }>>,
): Map<string, Demand> {
  const demand = new Map<string, Demand>();
  const queue: string[] = [];
  const inQueue = new Set<string>();

  const enqueue = (file: string): void => {
    if (!inQueue.has(file)) {
      inQueue.add(file);
      queue.push(file);
    }
  };

  const addDemand = (file: string, names: Iterable<string>, all: boolean): void => {
    let entry = demand.get(file);
    if (!entry) {
      entry = { all: false, names: new Set() };
      demand.set(file, entry);
    }
    let changed = false;
    if (all && !entry.all) {
      entry.all = true;
      changed = true;
    }
    if (!entry.all) {
      for (const name of names) {
        if (!entry.names.has(name)) {
          entry.names.add(name);
          changed = true;
        }
      }
    }
    if (changed) enqueue(file);
  };

  for (const ep of entrypointPaths) addDemand(ep, [], true);
  for (const edge of seedImports) addDemand(edge.target, edge.names, edge.all);

  while (queue.length > 0) {
    const file = queue.pop()!;
    inQueue.delete(file);
    const cur = demand.get(file);
    if (!cur) continue;
    const edges = resolvedReexports.get(file);
    if (!edges || edges.length === 0) continue;

    for (const edge of edges) {
      if (edge.exported === "*") {
        addDemand(edge.target, cur.names, cur.all);
      } else if (cur.all || cur.names.has(edge.exported)) {
        if (edge.sourceName === "*") addDemand(edge.target, [], true);
        else addDemand(edge.target, [edge.sourceName], false);
      }
    }
  }

  return demand;
}

export function sortExportMap(input: Map<string, string[]>): Record<string, string[]> {
  const entries = [...input.entries()]
    .map(([path, symbols]) => [path, [...new Set(symbols)].sort()] as const)
    .filter(([, symbols]) => symbols.length > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries);
}

interface SeedImport {
  target: string;
  names: ReadonlySet<string>;
  all: boolean;
}

interface ResolvedReexport {
  exported: string;
  sourceName: string;
  target: string;
}

function collectEntrypointSrcFiles(entrypoints: Entrypoints): Set<string> {
  const files = new Set<string>();
  for (const root of entrypoints.roots) {
    if (root.path.startsWith("src/")) files.add(root.path);
  }
  for (const loaded of entrypoints.loadedByPath) {
    if (loaded.path.startsWith("src/")) files.add(loaded.path);
  }
  return files;
}

function resolveProducerReexports(
  path: string,
  parsed: ModuleExportsAndImports,
  paths: ReadonlySet<string>,
): ResolvedReexport[] {
  const edges: ResolvedReexport[] = [];
  for (const edge of parsed.reexports) {
    const target = resolveTarget(path, edge.specifier, paths);
    if (target) edges.push({ exported: edge.exported, sourceName: edge.sourceName, target });
  }
  return edges;
}

function recordConsumerSeeds(
  path: string,
  parsed: ModuleExportsAndImports,
  producer: boolean,
  paths: ReadonlySet<string>,
  targetList: SeedImport[],
): void {
  for (const imp of parsed.imports) {
    const target = resolveTarget(path, imp.specifier, paths);
    if (target && target !== path) targetList.push({ target, names: imp.names, all: imp.all });
  }
  if (producer || parsed.reexports.length === 0) return;
  for (const edge of parsed.reexports) {
    const target = resolveTarget(path, edge.specifier, paths);
    if (!target || target === path) continue;
    const seed: SeedImport =
      edge.sourceName === "*"
        ? { target, names: new Set<string>(), all: true }
        : { target, names: new Set([edge.sourceName]), all: false };
    targetList.push(seed);
  }
}

function classifyUnusedExports(
  producerParsed: ReadonlyMap<string, ModuleExportsAndImports>,
  entrypointSrcFiles: ReadonlySet<string>,
  prodDemand: ReadonlyMap<string, Demand>,
  allDemand: ReadonlyMap<string, Demand>,
): { totalExports: number; deadExports: Record<string, string[]>; testOnlyExports: Record<string, string[]> } {
  const deadMap = new Map<string, string[]>();
  const testOnlyMap = new Map<string, string[]>();
  let totalExports = 0;

  for (const [path, parsed] of producerParsed) {
    totalExports += parsed.exports.size;
    if (entrypointSrcFiles.has(path)) continue;

    const pDem = prodDemand.get(path);
    const aDem = allDemand.get(path);
    const dead: string[] = [];
    const testOnly: string[] = [];

    for (const symbol of parsed.exports) {
      if (pDem !== undefined && (pDem.all || pDem.names.has(symbol))) continue;
      if (aDem !== undefined && (aDem.all || aDem.names.has(symbol))) testOnly.push(symbol);
      else dead.push(symbol);
    }

    if (dead.length > 0) deadMap.set(path, dead);
    if (testOnly.length > 0) testOnlyMap.set(path, testOnly);
  }

  return {
    totalExports,
    deadExports: sortExportMap(deadMap),
    testOnlyExports: sortExportMap(testOnlyMap),
  };
}

/** Scans a repository file tree for dead and test-only exports under `src/`. */
export function scanUnusedExports(tree: RepoFileTree, entrypoints: Entrypoints): UnusedExportsScan {
  const entrypointSrcFiles = collectEntrypointSrcFiles(entrypoints);
  const producerParsed = new Map<string, ModuleExportsAndImports>();
  const resolvedReexports = new Map<string, ResolvedReexport[]>();
  const prodSeedImports: SeedImport[] = [];
  const testSeedImports: SeedImport[] = [];
  let consumerFiles = 0;

  for (const path of [...tree.paths].sort()) {
    const producer = isProducerPath(path);
    const prodConsumer = isProdConsumerPath(path);
    const testConsumer = isTestConsumerPath(path);
    if (!producer && !prodConsumer && !testConsumer) continue;

    const source = tree.read(path);
    if (!producer && !path.startsWith("src/") && !source.includes("src")) continue;
    if (!producer && !source.includes("import") && !source.includes("require") && !source.includes("export")) continue;

    const parsed = analyzeModule(path, source);
    if (producer && !isGeneratedSource(source)) {
      producerParsed.set(path, parsed);
      const edges = resolveProducerReexports(path, parsed, tree.paths);
      if (edges.length > 0) resolvedReexports.set(path, edges);
    }

    if (prodConsumer || testConsumer) {
      consumerFiles += 1;
      recordConsumerSeeds(path, parsed, producer, tree.paths, prodConsumer ? prodSeedImports : testSeedImports);
    }
  }

  const prodDemand = propagateDemand(prodSeedImports, entrypointSrcFiles, resolvedReexports);
  const allDemand = propagateDemand([...prodSeedImports, ...testSeedImports], entrypointSrcFiles, resolvedReexports);
  const classified = classifyUnusedExports(producerParsed, entrypointSrcFiles, prodDemand, allDemand);

  return {
    producerFiles: producerParsed.size,
    consumerFiles,
    ...classified,
  };
}

export function buildRepositoryTree(root: string): RepoFileTree {
  const result = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    env: withoutGitRepositoryEnv(process.env),
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr.toString()}`);
  }
  const paths = new Set<string>();
  for (const path of result.stdout.toString().split("\0")) {
    if (!path) continue;
    if (!MODULE_RE.test(path)) continue;
    if (existsSync(join(root, path))) paths.add(path);
  }
  return { paths, read: (path) => readFileSync(join(root, path), "utf8") };
}
