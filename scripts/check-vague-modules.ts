/**
 * Module-hygiene downward-only ratchet for `src/` and `gui/src/` (`vagueFiles` and
 * non-`index.*` pure `wrapperReexports`). CLI flags: `--update`, `--json`.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { withoutGitRepositoryEnv } from "./git-repository-env";
import { matchingClose, tokenizeSource, type Token } from "./lib/ts-lexer";

export const BASELINE_REL = "tests/fixtures/vague-modules-baseline.json";

const PRODUCTION_MODULE_RE = /^(?:src|gui\/src)\/.+\.(?:[cm]?[jt]s|[jt]sx)$/;
const NOT_PRODUCTION_RE = /^(?:tests|gui\/tests|gui\/classic|gui\/dist)\/|\.test\.[cm]?[jt]sx?$/;
const DECLARATION_RE = /\.d\.[cm]?ts$/;
const EXT_STRIP_RE = /(?:\.d)?\.[cm]?[jt]sx?$/;

export const VAGUE_EXACT_STEMS = new Set([
  "helpers",
  "helper",
  "utils",
  "util",
  "utilities",
  "misc",
  "miscellaneous",
  "common",
  "shared",
  "general",
  "stuff",
  "extra",
  "extras",
  "temp",
  "tmp",
]);

const VAGUE_SUFFIX_RE = /(?:^|[-_.])(?:helpers|utils|util|utilities|misc|miscellaneous|common|shared)$/;

export interface ModuleHygieneBaseline {
  schemaVersion: 1;
  vagueFiles: string[];
  wrapperReexports: string[];
}

export interface ModuleHygieneScan {
  files: number;
  vagueFiles: string[];
  wrapperReexports: string[];
}

export interface ModuleHygieneEvaluation {
  addedVagueFiles: string[];
  resolvedVagueFiles: string[];
  addedWrapperReexports: string[];
  resolvedWrapperReexports: string[];
}

export function isScannedProductionModule(path: string): boolean {
  return PRODUCTION_MODULE_RE.test(path) && !NOT_PRODUCTION_RE.test(path);
}

/** Returns true when a module's basename is a vague dumping-ground name. */
export function isVagueModulePath(path: string): boolean {
  const base = posix.basename(path);
  const stem = base.replace(EXT_STRIP_RE, "").toLowerCase();
  if (VAGUE_EXACT_STEMS.has(stem)) return true;
  return VAGUE_SUFFIX_RE.test(stem);
}

function isIdent(token: Token | undefined, value?: string): boolean {
  return token !== undefined && token.kind === "ident" && (value === undefined || token.value === value);
}

function isPunct(token: Token | undefined, value: string): boolean {
  return token !== undefined && token.kind === "punct" && token.value === value;
}

function skipBalancedBraces(tokens: readonly Token[], openIndex: number): number {
  const close = matchingClose(tokens, openIndex);
  return close < tokens.length ? close + 1 : tokens.length;
}

function skipImportAttributesAndSemi(tokens: readonly Token[], start: number): number {
  let cursor = start;
  const attr = tokens[cursor];
  if (
    attr !== undefined &&
    attr.kind === "ident" &&
    (attr.value === "with" || attr.value === "assert") &&
    isPunct(tokens[cursor + 1], "{")
  ) {
    cursor = skipBalancedBraces(tokens, cursor + 1);
  }
  if (isPunct(tokens[cursor], ";")) cursor += 1;
  return cursor;
}

/** Parses `export [type] * [as ident] from "spec"` or `export [type] { ... } from "spec"`. */
function parseExportFrom(tokens: readonly Token[], index: number): number {
  let cursor = index;
  if (!isIdent(tokens[cursor], "export")) return -1;
  cursor += 1;
  if (isIdent(tokens[cursor], "type")) cursor += 1;

  if (isPunct(tokens[cursor], "*")) {
    cursor += 1;
    if (isIdent(tokens[cursor], "as")) {
      cursor += 1;
      if (!isIdent(tokens[cursor])) return -1;
      cursor += 1;
    }
  } else if (isPunct(tokens[cursor], "{")) {
    cursor = skipBalancedBraces(tokens, cursor);
  } else {
    return -1;
  }

  if (!isIdent(tokens[cursor], "from")) return -1;
  cursor += 1;
  if (tokens[cursor]?.kind !== "string") return -1;
  return skipImportAttributesAndSemi(tokens, cursor + 1);
}

function collectNamedImportLocals(tokens: readonly Token[], openIndex: number, locals: string[]): number {
  const close = matchingClose(tokens, openIndex);
  for (let j = openIndex + 1; j < close; j += 1) {
    const cur = tokens[j]!;
    if (cur.kind !== "ident") continue;
    const next = tokens[j + 1];
    if (cur.value === "as" && isIdent(next)) {
      locals.push(next!.value);
      j += 1;
    } else if (cur.value !== "type" && next?.value !== "as") {
      locals.push(cur.value);
    }
  }
  return close < tokens.length ? close + 1 : tokens.length;
}

function parseImportBindings(tokens: readonly Token[], start: number, locals: string[]): number {
  let cursor = start;
  if (isIdent(tokens[cursor])) {
    locals.push(tokens[cursor]!.value);
    cursor += 1;
    if (isPunct(tokens[cursor], ",")) cursor += 1;
  }
  if (isPunct(tokens[cursor], "*")) {
    cursor += 1;
    if (!isIdent(tokens[cursor], "as")) return -1;
    cursor += 1;
    if (!isIdent(tokens[cursor])) return -1;
    locals.push(tokens[cursor]!.value);
    return cursor + 1;
  }
  if (isPunct(tokens[cursor], "{")) {
    return collectNamedImportLocals(tokens, cursor, locals);
  }
  return cursor;
}

/** Parses a binding import (`import [type] <bindings> from "spec"`), rejecting side-effect imports. */
function parseBindingImport(
  tokens: readonly Token[],
  index: number,
  importedLocals: Set<string>,
): number {
  if (!isIdent(tokens[index], "import")) return -1;
  let cursor = index + 1;
  if (isIdent(tokens[cursor], "type")) cursor += 1;
  if (tokens[cursor]?.kind === "string") return -1;

  const locals: string[] = [];
  cursor = parseImportBindings(tokens, cursor, locals);
  if (cursor === -1 || !isIdent(tokens[cursor], "from")) return -1;
  cursor += 1;
  if (tokens[cursor]?.kind !== "string") return -1;

  const end = skipImportAttributesAndSemi(tokens, cursor + 1);
  for (const name of locals) importedLocals.add(name);
  return end;
}

/** Parses `export [type] { ... } [;]` or `export default <importedIdent> [;]`. */
function parseLocalReexport(
  tokens: readonly Token[],
  index: number,
  importedLocals: ReadonlySet<string>,
): number {
  let cursor = index;
  if (tokens[cursor]?.kind !== "ident" || tokens[cursor]!.value !== "export") return -1;
  cursor += 1;
  if (tokens[cursor]?.kind === "ident" && tokens[cursor]!.value === "default") {
    const target = tokens[cursor + 1];
    if (!target || target.kind !== "ident" || !importedLocals.has(target.value)) return -1;
    cursor += 2;
    if (tokens[cursor]?.kind === "punct" && tokens[cursor]!.value === ";") cursor += 1;
    // Must end the statement (next token must be EOF, `;`, `import`, or `export`).
    const next = tokens[cursor];
    if (next && !(next.kind === "punct" && next.value === ";") && !(next.kind === "ident" && (next.value === "import" || next.value === "export"))) {
      return -1;
    }
    return cursor;
  }
  if (tokens[cursor]?.kind === "ident" && tokens[cursor]!.value === "type") cursor += 1;
  if (tokens[cursor]?.kind !== "punct" || tokens[cursor]!.value !== "{") return -1;
  cursor = skipBalancedBraces(tokens, cursor);
  if (tokens[cursor]?.kind === "ident" && tokens[cursor]!.value === "from") return -1;
  if (tokens[cursor]?.kind === "punct" && tokens[cursor]!.value === ";") cursor += 1;
  return cursor;
}

/**
 * Returns true when a non-`index.*` source file is a pure wrapper re-export shim
 * (only re-exports / binding imports re-exported with zero local declarations or logic).
 */
export function isWrapperReexportShim(path: string, source: string): boolean {
  if (DECLARATION_RE.test(path)) return false;
  const stem = posix.basename(path).replace(EXT_STRIP_RE, "").toLowerCase();
  if (stem === "index") return false;
  if (!source.includes("export")) return false;

  const { tokens } = tokenizeSource(source, { jsx: path.endsWith(".tsx") || path.endsWith(".jsx") });
  let cursor = 0;
  let exportCount = 0;
  let importCount = 0;
  let localExportListCount = 0;
  const importedLocals = new Set<string>();

  while (cursor < tokens.length) {
    if (tokens[cursor]!.kind === "punct" && tokens[cursor]!.value === ";") {
      cursor += 1;
      continue;
    }
    const afterExportFrom = parseExportFrom(tokens, cursor);
    if (afterExportFrom !== -1) {
      exportCount += 1;
      cursor = afterExportFrom;
      continue;
    }
    const afterImport = parseBindingImport(tokens, cursor, importedLocals);
    if (afterImport !== -1) {
      importCount += 1;
      cursor = afterImport;
      continue;
    }
    const afterLocalExport = parseLocalReexport(tokens, cursor, importedLocals);
    if (afterLocalExport !== -1) {
      localExportListCount += 1;
      exportCount += 1;
      cursor = afterLocalExport;
      continue;
    }
    // Any other statement (local declaration, side effect, expression, non-forwarded default) disqualifies.
    return false;
  }

  // Must actually export something; local `export { ... }` / `export default x` only counts when paired with imports.
  if (exportCount === 0) return false;
  if (localExportListCount > 0 && importCount === 0) return false;
  return true;
}

export function emptyBaseline(): ModuleHygieneBaseline {
  return { schemaVersion: 1, vagueFiles: [], wrapperReexports: [] };
}

export function loadBaseline(text: string): ModuleHygieneBaseline {
  const raw = JSON.parse(text) as Partial<ModuleHygieneBaseline>;
  if (
    !raw ||
    raw.schemaVersion !== 1 ||
    !Array.isArray(raw.vagueFiles) ||
    !Array.isArray(raw.wrapperReexports) ||
    !raw.vagueFiles.every((entry) => typeof entry === "string") ||
    !raw.wrapperReexports.every((entry) => typeof entry === "string")
  ) {
    throw new Error(`invalid ${BASELINE_REL}`);
  }
  return {
    schemaVersion: 1,
    vagueFiles: [...new Set(raw.vagueFiles)].sort(),
    wrapperReexports: [...new Set(raw.wrapperReexports)].sort(),
  };
}

export function evaluateScan(
  scan: Pick<ModuleHygieneScan, "vagueFiles" | "wrapperReexports">,
  baseline: ModuleHygieneBaseline,
): ModuleHygieneEvaluation {
  const baseVague = new Set(baseline.vagueFiles);
  const curVague = new Set(scan.vagueFiles);
  const baseWrapper = new Set(baseline.wrapperReexports);
  const curWrapper = new Set(scan.wrapperReexports);

  return {
    addedVagueFiles: scan.vagueFiles.filter((p) => !baseVague.has(p)).sort(),
    resolvedVagueFiles: baseline.vagueFiles.filter((p) => !curVague.has(p)).sort(),
    addedWrapperReexports: scan.wrapperReexports.filter((p) => !baseWrapper.has(p)).sort(),
    resolvedWrapperReexports: baseline.wrapperReexports.filter((p) => !curWrapper.has(p)).sort(),
  };
}

/** Downward-only baseline update: strictly removes resolved paths when `seed=false`. */
export function updateBaseline(
  scan: Pick<ModuleHygieneScan, "vagueFiles" | "wrapperReexports">,
  baseline: ModuleHygieneBaseline,
  seed: boolean,
): ModuleHygieneBaseline {
  if (seed) {
    return {
      schemaVersion: 1,
      vagueFiles: [...new Set(scan.vagueFiles)].sort(),
      wrapperReexports: [...new Set(scan.wrapperReexports)].sort(),
    };
  }
  const curVague = new Set(scan.vagueFiles);
  const curWrapper = new Set(scan.wrapperReexports);
  return {
    schemaVersion: 1,
    vagueFiles: baseline.vagueFiles.filter((p) => curVague.has(p)).sort(),
    wrapperReexports: baseline.wrapperReexports.filter((p) => curWrapper.has(p)).sort(),
  };
}

export function listProductionModules(root: string): string[] {
  const result = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src", "gui/src"],
    { cwd: root, env: withoutGitRepositoryEnv(process.env) },
  );
  if (result.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr.toString()}`);
  }
  return result.stdout
    .toString()
    .split("\0")
    .filter((path) => path !== "" && isScannedProductionModule(path) && existsSync(join(root, path)))
    .sort();
}

export function scanRepositoryModules(root: string): ModuleHygieneScan {
  const paths = listProductionModules(root);
  const vagueFiles: string[] = [];
  const wrapperReexports: string[] = [];

  for (const path of paths) {
    if (isVagueModulePath(path)) vagueFiles.push(path);
    const source = readFileSync(join(root, path), "utf8");
    if (isWrapperReexportShim(path, source)) wrapperReexports.push(path);
  }

  return {
    files: paths.length,
    vagueFiles: vagueFiles.sort(),
    wrapperReexports: wrapperReexports.sort(),
  };
}

if (import.meta.main) {
  const started = performance.now();
  const root = resolve(import.meta.dir, "..");
  const baselinePath = join(root, BASELINE_REL);
  const existed = existsSync(baselinePath);
  const baseline = existed ? loadBaseline(readFileSync(baselinePath, "utf8")) : emptyBaseline();
  const scan = scanRepositoryModules(root);
  const ms = Math.round(performance.now() - started);

  if (process.argv.includes("--update")) {
    const next = updateBaseline(scan, baseline, !existed);
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
    console.log(
      `wrote ${BASELINE_REL} (${next.vagueFiles.length} vague files, ${next.wrapperReexports.length} wrapper re-exports in ${ms} ms)`,
    );
    process.exit(0);
  }

  const evaluation = evaluateScan(scan, baseline);
  const regressions = evaluation.addedVagueFiles.length + evaluation.addedWrapperReexports.length;
  const resolved = evaluation.resolvedVagueFiles.length + evaluation.resolvedWrapperReexports.length;

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ files: scan.files, ms, ...evaluation }, null, 2));
  } else if (regressions === 0) {
    const note = resolved > 0 ? `, ${resolved} resolved (--update)` : "";
    console.log(
      `check:vague-modules passed: ${scan.files} modules scanned, ${scan.vagueFiles.length} baselined vague filenames, ${scan.wrapperReexports.length} baselined wrapper re-exports${note} (${ms} ms)`,
    );
  } else {
    for (const file of evaluation.addedVagueFiles) {
      console.error(`  - [NEW VAGUE MODULE] ${file} (name the file after its domain responsibility instead of a dumping-ground suffix)`);
    }
    for (const file of evaluation.addedWrapperReexports) {
      console.error(`  - [NEW WRAPPER RE-EXPORT] ${file} (non-index pure re-export shim; import the owning module directly or use index.ts)`);
    }
    console.error(`check:vague-modules failed: ${regressions} new violation(s) (${ms} ms)`);
  }
  process.exit(regressions === 0 ? 0 : 1);
}
