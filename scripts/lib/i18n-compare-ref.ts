import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { withoutGitRepositoryEnv } from "../git-repository-env";
import { GUI_LOCALES, localeExportName, walkFiles, type GuiLocale } from "./i18n-layout";

type Dictionary = Record<string, string>;
type Tables = Map<string, Map<GuiLocale | "all", Dictionary>>;

const NATIVE_MAIN_FILE = "native-main-translations.ts";

/** The dashboard source and the proxy source that it imports. */
const SOURCE_DIRS = ["gui/src", "src"] as const;

export interface LocaleComparison {
  table: string;
  /** "all" for modules that are compared as a whole. */
  locale: GuiLocale | "all";
  /** Number of keys at the compared ref. */
  keys: number;
  added: string[];
  removed: string[];
  changed: Array<{ key: string; before: string; after: string }>;
}

export interface CompareRefResult {
  ref: string;
  commit: string;
  comparisons: LocaleComparison[];
  differences: number;
}

/** Modules that keep all locales in one exported record, compared beside the catalogs. */
const RECORD_TABLES = [
  { table: "registry", file: "catalogs.ts", exportName: "DICTS" },
  { table: "lab overrides", file: "lab-translations.ts", exportName: "LAB_CATALOG_OVERRIDES" },
  { table: "native main", file: NATIVE_MAIN_FILE, exportName: "NATIVE_MAIN_TRANSLATIONS" },
  { table: "routing labels", file: "routing-compatibility-labels.ts", exportName: "ROUTING_COMPATIBILITY_FIELD_LABELS" },
] as const;

function git(repoRoot: string, args: string[], extraEnv: Record<string, string> = {}, stdin?: Uint8Array): Uint8Array {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: repoRoot,
    env: { ...withoutGitRepositoryEnv(process.env), ...extraEnv },
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(result.stderr).trim() || "no such ref"}`);
  }
  return result.stdout;
}

/**
 * Write the source directories as they were at `commit` into `target/tree`. A private index keeps the caller's index
 * and working tree out of it.
 */
function exportSource(repoRoot: string, commit: string, target: string): void {
  const env = { GIT_INDEX_FILE: join(target, "index") };
  git(repoRoot, ["read-tree", commit], env);
  const paths = git(repoRoot, ["ls-files", "-z", "--", ...SOURCE_DIRS], env);
  if (paths.length === 0) throw new Error(`${commit} has no ${SOURCE_DIRS.join(" or ")}`);
  const prefix = `${target.replaceAll("\\", "/")}/tree/`;
  git(repoRoot, ["checkout-index", "-z", "--stdin", `--prefix=${prefix}`], env, paths);
}

function requireDictionary(value: unknown, what: string): Dictionary {
  if (!value || typeof value !== "object") throw new Error(`${what} is missing`);
  const entries = Object.entries(value);
  if (entries.length === 0) throw new Error(`${what} is empty`);
  for (const [key, text] of entries) {
    if (typeof text !== "string") throw new Error(`${what} has a value that is not a string: ${key}`);
  }
  return value as Dictionary;
}

/** The modules that the locale entries import, directly or not, with the names imported from each. */
function catalogImports(i18nDir: string): Map<string, Set<string>> {
  const imported = new Map<string, Set<string>>();
  const visited = new Set<string>();
  const visit = (file: string): void => {
    if (visited.has(file) || !existsSync(file)) return;
    visited.add(file);
    const source = readFileSync(file, "utf8");
    for (const [, names, specifier] of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"(\.[^"]+)"/g)) {
      const target = join(dirname(file), `${specifier}.ts`);
      const known = imported.get(target) ?? new Set<string>();
      for (const name of names!.split(",")) known.add(name.trim());
      imported.set(target, known);
      visit(target);
    }
  };
  for (const locale of GUI_LOCALES) visit(join(i18nDir, `${locale}.ts`));
  return imported;
}

/**
 * The text modules that a component reads without a catalog, each by the hash of its source. Their
 * shapes differ, from tables to functions that look up one text, so the source stands for the texts
 * written in it. That can report a change that is not in a text. A copy table that exports nothing but
 * what the catalogs import is left out: the catalogs show its texts, and it can be split or moved.
 */
async function hashStandaloneModules(i18nDir: string): Promise<Dictionary> {
  const imported = catalogImports(i18nDir);
  const hashes: Dictionary = {};
  for (const file of walkFiles(i18nDir, path => /-(?:copy|labels|translations|overrides)\.ts$/.test(path))) {
    const name = relative(i18nDir, file).replaceAll("\\", "/");
    if (name === NATIVE_MAIN_FILE) continue; // Exports only the table that is compared above.
    const names = imported.get(file);
    if (names) {
      const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
      if (Object.keys(mod).every(exported => names.has(exported))) continue;
    }
    const source = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
    hashes[name] = new Bun.CryptoHasher("sha256").update(source).digest("hex");
  }
  return hashes;
}

/**
 * Load every form in which a locale reaches the dashboard: the catalog that `<locale>.ts` exports, the
 * registry, what the lazy loader returns, and the tables beside them. They stay separate, so that the
 * lab overrides cannot hide a changed key underneath them.
 */
async function loadTables(root: string, label: string): Promise<Tables> {
  const i18nDir = join(root, "gui/src/i18n");
  const load = async (file: string) =>
    (await import(pathToFileURL(join(i18nDir, file)).href)) as Record<string, unknown>;

  const catalogs = new Map<GuiLocale, Dictionary>();
  for (const locale of GUI_LOCALES) {
    const catalog = (await load(`${locale}.ts`))[localeExportName(locale)];
    catalogs.set(locale, requireDictionary(catalog, `${label}: catalog "${locale}"`));
  }
  const tables: Tables = new Map([["catalog", catalogs]]);
  if (existsSync(join(i18nDir, "loader.ts"))) {
    const { loadLocaleCatalog } = await load("loader.ts") as { loadLocaleCatalog(locale: GuiLocale): Promise<unknown> };
    const loaded = new Map<GuiLocale, Dictionary>();
    for (const locale of GUI_LOCALES) {
      loaded.set(locale, requireDictionary(await loadLocaleCatalog(locale), `${label}: loaded "${locale}"`));
    }
    tables.set("loader", loaded);
  }
  for (const { table, file, exportName } of RECORD_TABLES) {
    if (!existsSync(join(i18nDir, file))) continue;
    const record = (await load(file))[exportName] as Partial<Record<GuiLocale, unknown>> | undefined;
    if (!record) throw new Error(`${label}: ${file} does not export ${exportName}`);
    tables.set(table, new Map(GUI_LOCALES.map(locale =>
      [locale, requireDictionary(record[locale], `${label}: ${table} "${locale}"`)])));
  }
  tables.set("standalone modules", new Map([["all", await hashStandaloneModules(i18nDir)]]));
  return tables;
}

export function compareDictionaries(
  before: Dictionary,
  after: Dictionary,
): Pick<LocaleComparison, "added" | "removed" | "changed"> {
  const changed: LocaleComparison["changed"] = [];
  const removed: string[] = [];
  for (const [key, value] of Object.entries(before)) {
    if (!Object.hasOwn(after, key)) removed.push(key);
    else if (after[key] !== value) changed.push({ key, before: value, after: after[key]! });
  }
  const added = Object.keys(after).filter(key => !Object.hasOwn(before, key));
  return { added, removed, changed };
}

/**
 * Compare every key and value of all locales in the working tree with those at `ref`. This runs the
 * locale modules and the loader of that ref, so pass only a ref whose code you would run.
 *
 * This compares texts. Code that works on them at run time, such as `interpolate` in shared.ts, is not a
 * key or a value and is not compared. It throws when either
 * side cannot be read completely, and never reports that as "no differences".
 */
export async function compareWithRef(repoRoot: string, ref: string): Promise<CompareRefResult> {
  const commit = new TextDecoder()
    .decode(git(repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]))
    .trim();
  const scratch = mkdtempSync(join(tmpdir(), "ocx-i18n-ref-"));
  try {
    exportSource(repoRoot, commit, scratch);
    const before = await loadTables(join(scratch, "tree"), ref);
    // A fresh copy too: a module this process has already imported would come back as it was then.
    for (const dir of SOURCE_DIRS) {
      if (existsSync(join(repoRoot, dir))) cpSync(join(repoRoot, dir), join(scratch, "current", dir), { recursive: true });
    }
    const after = await loadTables(join(scratch, "current"), "working tree");
    const comparisons: LocaleComparison[] = [];
    for (const table of new Set([...before.keys(), ...after.keys()])) {
      for (const locale of new Set([...before.get(table)?.keys() ?? [], ...after.get(table)?.keys() ?? []])) {
        const old = before.get(table)?.get(locale) ?? {};
        const difference = compareDictionaries(old, after.get(table)?.get(locale) ?? {});
        comparisons.push({ table, locale, keys: Object.keys(old).length, ...difference });
      }
    }
    const differences = comparisons.reduce(
      (sum, row) => sum + row.added.length + row.removed.length + row.changed.length, 0);
    return { ref, commit, comparisons, differences };
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
