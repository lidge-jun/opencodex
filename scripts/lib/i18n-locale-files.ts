import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { copySourceLookup } from "./i18n-copy-sources";
import {
  GUI_LOCALES,
  loadTypeScript,
  localeExportName,
  normalizeRel,
  walkFiles,
  type GuiLocale,
  type TsNode,
  type TsSourceFile,
} from "./i18n-layout";
import {
  domainByPrefix,
  domainExportName,
  domainOfKey,
  LOCALE_DOMAINS,
  type LocaleDomainTable,
} from "./i18n-domains";

const I18N_REL = "gui/src/i18n";
const DOMAIN_TABLE_REL = "scripts/lib/i18n-domains.ts";
const FIX_COMMAND = "bun run check:i18n --fix-layout";

/** Belongs to one --fix-layout run while it replaces files. It is left behind only when that run was killed. */
const WORK_REL = `${I18N_REL}/.layout-work`;
const RECOVERY = [
  "Another --fix-layout run is active or was killed. If none is active, undo it with these steps, in this order.",
  `1. Copy each file of ${WORK_REL}/undone that differs from its copy in ${WORK_REL}/staged back into ${I18N_REL}, unless a newer one is there.`,
  `2. In ${I18N_REL}, delete each file that is identical to its copy in ${WORK_REL}/staged.`,
  `3. Copy back each file of ${WORK_REL}/original that is now missing.`,
  `4. Delete ${WORK_REL}.`,
].join("\n    ");

/**
 * Size limit for one TypeScript file under gui/src/i18n, in UTF-8 bytes with LF line ends, which is
 * what git stores. A CRLF checkout therefore gets the same answer as CI.
 */
export const MAX_I18N_FILE_BYTES = 48 * 1024;

export interface LayoutError {
  kind: "unreadable-source" | "spread-locale-mismatch" | "duplicate-key" | "unmapped-key" | "layout-drift" | "oversized-file";
  file: string;
  key?: string;
  detail: string;
}

export interface LocaleLayoutOptions {
  domains?: LocaleDomainTable;
  /** Give each key that a locale lacks the English text, to be translated before shipping. */
  seedMissingFromEnglish?: boolean;
}

export interface LocaleLayoutPlan {
  /** Problems that --fix-layout cannot resolve. Nothing is written while one exists. */
  blocking: LayoutError[];
  /** The text of each file that was read, with LF line ends. */
  sources: Map<string, string>;
  /** Every file of the layout with its expected text. */
  files: Map<string, string>;
  /** Locale modules on disk that the layout does not have. All of their keys are in `files`. */
  stale: string[];
  /** The copy tables that every entry spreads, in order. */
  copyTables: CopyTableSpread[];
  /** Key to string literal as written, for every key a locale holds itself. */
  keys: Map<GuiLocale, Map<string, string>>;
  /** Keys each locale holds itself, with the module they belong to. */
  keyFiles: Map<GuiLocale, Map<string, string>>;
  seeded: Map<GuiLocale, string[]>;
}

interface Entry {
  key: string;
  /** The string literal exactly as written, so moving a key cannot re-encode its value. */
  literal: string;
  comments: string[];
}

interface CopyTableSpread {
  callee: string;
  specifier: string;
  /** The argument as written, for example `"de"`. */
  argument: string;
}

interface ParsedCatalog {
  entries: Entry[];
  copyTables: CopyTableSpread[];
  moduleSpreads: Array<{ name: string; specifier: string | undefined }>;
}

class UnreadableSource extends Error {}

function readNormalized(path: string): string {
  return readFileSync(path, "utf8").replaceAll("\r\n", "\n");
}

/** The comments in the gap between two entries, one element per source line, without indentation. */
function commentsIn(gap: string): string[] {
  return gap
    .split("\n")
    .map(line => line.trim())
    .filter(line => line !== "" && line !== ",");
}

/**
 * Read a catalog file that holds imports, one exported object, and in English the `TKey` alias.
 * Anything else is refused, because rendering the file again would drop it.
 */
function parseCatalog(repoRoot: string, path: string, text: string, exportName: string, header: readonly string[]): ParsedCatalog {
  const ts = loadTypeScript(repoRoot);
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS) as TsSourceFile;
  const refuse = (node: TsNode, reason: string): never => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    throw new UnreadableSource(`line ${line + 1}: ${reason}`);
  };

  const allowedComments = new Set(header.map(line => line.trim()));
  const imports = new Map<string, string>();
  let object = null as TsNode | null;
  ts.forEachChild(sf, statement => {
    const source = text.slice(statement.getStart(sf), statement.end);
    const comments = commentsIn(text.slice(statement.pos, statement.getStart(sf)));
    if (comments.some(line => !allowedComments.has(line))) {
      refuse(statement, "a comment outside the object would be lost. Put it above the key it explains");
    }
    if (source === "") return;
    const imported = /^import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)";?$/.exec(source);
    if (imported && !/\/[/*]/.test(source)) {
      for (const name of imported[1]!.split(",")) imports.set(name.trim(), imported[2]!);
      return;
    }
    if (/^export type TKey = keyof typeof en;?$/.test(source)) return;
    if (/^export const (\w+)/.exec(source)?.[1] !== exportName || object) {
      refuse(statement, `expected only imports and "export const ${exportName}"`);
    }
    const find = (node: TsNode): void => {
      if (object) return;
      if (ts.isObjectLiteralExpression(node)) object = node;
      else ts.forEachChild(node, find);
    };
    find(statement);
    // Only the literal is read, so anything wrapped around it, such as Object.assign, must be refused.
    const before = object ? text.slice(statement.getStart(sf), object.getStart(sf)) : "";
    const after = object ? text.slice(object.end, statement.end) : "";
    if (
      !/^export const \w+(?:: Record<(?:TKey|keyof typeof source), string>)? = $/.test(before)
      || !/^(?: as const)?;?$/.test(after)
    ) {
      refuse(statement, `"${exportName}" must be a plain object`);
    }
  });
  if (!object || !ts.isObjectLiteralExpression(object)) {
    throw new UnreadableSource(`no exported object "${exportName}"`);
  }
  const catalog = object as TsNode & { properties: readonly TsNode[] };

  const entries: Entry[] = [];
  const copyTables: CopyTableSpread[] = [];
  const moduleSpreads: ParsedCatalog["moduleSpreads"] = [];
  for (const [index, property] of catalog.properties.entries()) {
    const gap = text.slice(property.pos, property.getStart(sf));
    const comments = commentsIn(gap);
    const previous = catalog.properties[index - 1];
    if (previous && text.slice(previous.end, property.pos).trim() !== ",") {
      refuse(previous, "a comment between a value and its comma would be lost");
    }
    if (previous && commentsIn(gap.split("\n")[0]!).length > 0) {
      refuse(property, "the comment after the previous entry must be on its own line above the key it explains");
    }
    if (ts.isSpreadAssignment(property)) {
      if (comments.length > 0) refuse(property, "a comment on a spread would be lost");
      const { expression } = property;
      if (ts.isIdentifier(expression)) {
        moduleSpreads.push({ name: expression.text, specifier: imports.get(expression.text) });
        continue;
      }
      if (!ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression) || expression.arguments.length !== 1) {
        return refuse(property, "a spread must be a domain module or a copy table call");
      }
      const callee = expression.expression.text;
      const specifier = imports.get(callee);
      if (specifier === undefined) return refuse(property, `"${callee}" is not imported by name`);
      const argument = expression.arguments[0]!;
      copyTables.push({ callee, specifier, argument: text.slice(argument.getStart(sf), argument.end) });
      continue;
    }
    if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name) || !ts.isStringLiteralLike(property.initializer)) {
      return refuse(property, "an entry must be a quoted key with a plain string value");
    }
    const { initializer } = property;
    const between = text.slice(property.name.end, initializer.getStart(sf)).trim();
    if (between !== ":") refuse(property, "a comment between a key and its value would be lost");
    entries.push({
      key: property.name.text,
      literal: text.slice(initializer.getStart(sf), initializer.end),
      comments,
    });
  }
  const end = catalog.properties.at(-1)?.end ?? catalog.getStart(sf) + 1;
  if (commentsIn(text.slice(end, catalog.end - 1)).length > 0) {
    throw new UnreadableSource("a comment after the last entry would be lost");
  }
  return { entries, copyTables, moduleSpreads };
}

function renderModule(locale: GuiLocale, domain: string, entries: readonly Entry[]): string {
  const name = domainExportName(domain);
  const body = entries.flatMap(entry => [
    ...entry.comments.map(line => `  ${line.startsWith("*") ? ` ${line}` : line}`),
    `  ${JSON.stringify(entry.key)}: ${entry.literal},`,
  ]);
  if (locale === "en") {
    return [`export const ${name} = {`, ...body, "} as const;", ""].join("\n");
  }
  return [
    `import type { ${name} as source } from "../en/${domain}";`,
    "",
    `export const ${name}: Record<keyof typeof source, string> = {`,
    ...body,
    "};",
    "",
  ].join("\n");
}

function entryHeader(locale: GuiLocale): string[] {
  if (locale !== "en") {
    return [`/** The strings are in \`locales/${locale}/\`. \`${FIX_COMMAND}\` writes this file. */`];
  }
  return [
    "/**",
    " * English catalog, the source of truth: its keys define `TKey`, and every other locale must have",
    " * exactly those keys. `{cmd}` renders a <code> chip through <Trans>, other `{name}` parts are plain",
    " * interpolations. The strings are in `locales/en/`. After adding one, run",
    ` * \`${FIX_COMMAND}\`, which also writes this file.`,
    " */",
  ];
}

function renderEntry(locale: GuiLocale, domains: readonly string[], copyTables: readonly CopyTableSpread[]): string {
  const english = locale === "en";
  return [
    ...copyTables.map(table => `import { ${table.callee} } from "${table.specifier}";`),
    ...domains.map(domain => `import { ${domainExportName(domain)} } from "./locales/${locale}/${domain}";`),
    ...(english ? [] : ['import type { TKey } from "./en";']),
    "",
    ...entryHeader(locale),
    english ? "export const en = {" : `export const ${localeExportName(locale)}: Record<TKey, string> = {`,
    ...copyTables.map(table => `  ...${table.callee}("${locale}"),`),
    ...domains.map(domain => `  ...${domainExportName(domain)},`),
    english ? "} as const;" : "};",
    ...(english ? ["", "export type TKey = keyof typeof en;"] : []),
    "",
  ].join("\n");
}

/** Work out the whole locale layout from the sources on disk. Reads only. */
export function planLocaleLayout(repoRoot: string, options: LocaleLayoutOptions = {}): LocaleLayoutPlan {
  const domains = options.domains ?? LOCALE_DOMAINS;
  const owners = domainByPrefix(domains);
  const i18nDir = join(repoRoot, I18N_REL);
  const plan: LocaleLayoutPlan = {
    blocking: [], sources: new Map(), files: new Map(), stale: [], copyTables: [], keys: new Map(), keyFiles: new Map(), seeded: new Map(),
  };

  if (existsSync(join(repoRoot, WORK_REL))) {
    plan.blocking.push({ kind: "unreadable-source", file: WORK_REL, detail: RECOVERY });
  }
  const localeDirs = walkFiles(join(i18nDir, "locales"), () => true).map(path => normalizeRel(repoRoot, path));
  const catalogs = new Map<GuiLocale, { entries: Map<string, Entry>; copyTables: CopyTableSpread[] }>();

  for (const locale of GUI_LOCALES) {
    const entries = new Map<string, Entry>();
    let copyTables: CopyTableSpread[] = [];
    const modulePrefix = `${I18N_REL}/locales/${locale}/`;
    const sources = [
      { rel: `${I18N_REL}/${locale}.ts`, exportName: localeExportName(locale) },
      ...localeDirs
        .filter(rel => rel.startsWith(modulePrefix) && /^[a-z0-9-]+\.ts$/.test(rel.slice(modulePrefix.length)))
        .map(rel => ({ rel, exportName: domainExportName(rel.slice(modulePrefix.length, -3)) })),
    ];
    const modules = new Map(sources.slice(1).map(({ rel, exportName }) =>
      [exportName, `./${rel.slice(I18N_REL.length + 1, -3)}`]));
    for (const [index, { rel, exportName }] of sources.entries()) {
      const isEntry = index === 0;
      let parsed: ParsedCatalog;
      try {
        if (!existsSync(join(repoRoot, rel))) throw new UnreadableSource("the file is missing");
        const text = readNormalized(join(repoRoot, rel));
        parsed = parseCatalog(repoRoot, rel, text, exportName, isEntry ? entryHeader(locale) : []);
        plan.sources.set(rel, text);
        const spreads = isEntry
          // The module must be this locale's own, or the entry would show another text than the module read here.
          ? parsed.moduleSpreads
              .filter(({ name, specifier }) => specifier === undefined || modules.get(name) !== specifier)
              .map(({ name, specifier }) => `${name} from "${specifier}"`)
          : [...parsed.moduleSpreads.map(({ name }) => name), ...parsed.copyTables.map(table => table.callee)];
        if (spreads.length > 0) throw new UnreadableSource(`unexpected spread: ${spreads.join(", ")}`);
      } catch (error) {
        if (!(error instanceof UnreadableSource)) throw error;
        plan.blocking.push({ kind: "unreadable-source", file: rel, detail: `Cannot read ${rel}: ${error.message}` });
        continue;
      }
      if (isEntry) copyTables = parsed.copyTables;
      for (const entry of parsed.entries) {
        if (entries.has(entry.key)) {
          plan.blocking.push({
            kind: "duplicate-key", file: rel, key: entry.key,
            detail: `"${entry.key}" is defined more than once for "${locale}", again in ${rel}`,
          });
          continue;
        }
        entries.set(entry.key, entry);
      }
    }
    catalogs.set(locale, { entries, copyTables });
  }
  for (const rel of localeDirs) {
    if (!plan.sources.has(rel) && !plan.blocking.some(error => error.file === rel)) {
      plan.blocking.push({
        kind: "unreadable-source", file: rel,
        detail: `${rel} is not a locale module. Expected ${I18N_REL}/locales/<locale>/<domain>.ts`,
      });
    }
  }

  const english = catalogs.get("en")!;
  plan.copyTables = english.copyTables;
  const unmapped = new Map<string, string>();
  for (const [locale, { entries, copyTables }] of catalogs) {
    for (const table of copyTables) {
      // Not repaired: which text the locale should show is a decision, not a layout question.
      if (table.argument !== `"${locale}"`) {
        plan.blocking.push({
          kind: "spread-locale-mismatch", file: `${I18N_REL}/${locale}.ts`,
          detail: `${table.callee}(${table.argument}) in ${I18N_REL}/${locale}.ts should pass "${locale}"`,
        });
      }
      if (!english.copyTables.some(known => known.callee === table.callee && known.specifier === table.specifier)) {
        plan.blocking.push({
          kind: "unreadable-source", file: `${I18N_REL}/${locale}.ts`,
          detail: `${I18N_REL}/${locale}.ts spreads ${table.callee} from "${table.specifier}", which ${I18N_REL}/en.ts does not`,
        });
      }
    }
    for (const key of entries.keys()) {
      if (domainOfKey(key, owners) === null && !unmapped.has(key)) unmapped.set(key, `${I18N_REL}/${locale}.ts`);
    }
  }
  for (const [key, file] of unmapped) {
    plan.blocking.push({
      kind: "unmapped-key", file, key,
      detail: `"${key}" has no domain. Add its prefix to ${DOMAIN_TABLE_REL}, then run \`${FIX_COMMAND}\``,
    });
  }
  if (plan.blocking.length > 0) return plan;

  const usedDomains = Object.keys(domains).filter(domain =>
    [...catalogs.values()].some(({ entries }) => [...entries.keys()].some(key => domainOfKey(key, owners) === domain)));
  for (const [locale, { entries }] of catalogs) {
    if (options.seedMissingFromEnglish) {
      const missing = [...english.entries.values()].filter(entry => !entries.has(entry.key));
      for (const entry of missing) entries.set(entry.key, { ...entry, comments: [] });
      plan.seeded.set(locale, missing.map(entry => entry.key));
    }
    plan.keys.set(locale, new Map([...entries].map(([key, entry]) => [key, entry.literal])));
    // English order everywhere, so the same module reads alike in two locales. Keys English lacks go last.
    const ordered = [
      ...[...english.entries.keys()].flatMap(key => entries.get(key) ?? []),
      ...[...entries.values()].filter(entry => !english.entries.has(entry.key)),
    ];
    const byDomain = new Map<string, Entry[]>(usedDomains.map(domain => [domain, []]));
    const keyFiles = new Map<string, string>();
    for (const entry of ordered) {
      const domain = domainOfKey(entry.key, owners)!;
      byDomain.get(domain)!.push(entry);
      keyFiles.set(entry.key, `${I18N_REL}/locales/${locale}/${domain}.ts`);
    }
    for (const [domain, group] of byDomain) {
      plan.files.set(`${I18N_REL}/locales/${locale}/${domain}.ts`, renderModule(locale, domain, group));
    }
    plan.keyFiles.set(locale, keyFiles);
  }
  for (const locale of GUI_LOCALES) {
    plan.files.set(`${I18N_REL}/${locale}.ts`, renderEntry(locale, usedDomains, english.copyTables));
  }
  plan.stale = [...plan.sources.keys()].filter(rel => !plan.files.has(rel)).sort();
  return plan;
}

/** Compare the locale files on disk with the plan, and every i18n file with the size limit. */
export function checkLocaleLayout(repoRoot: string, plan: LocaleLayoutPlan): LayoutError[] {
  const errors = [...plan.blocking];
  for (const [rel, expected] of plan.files) {
    const path = join(repoRoot, rel);
    if (existsSync(path) && readNormalized(path) === expected) continue;
    errors.push({
      kind: "layout-drift", file: rel,
      detail: `${rel} ${existsSync(path) ? "differs from" : "is missing from"} the locale layout. Run \`${FIX_COMMAND}\``,
    });
  }
  for (const rel of plan.stale) {
    errors.push({ kind: "layout-drift", file: rel, detail: `${rel} is not part of the locale layout. Run \`${FIX_COMMAND}\`` });
  }
  for (const path of walkFiles(join(repoRoot, I18N_REL), path => /\.tsx?$/.test(path))) {
    const rel = normalizeRel(repoRoot, path);
    const bytes = Buffer.byteLength(readNormalized(path));
    if (bytes <= MAX_I18N_FILE_BYTES) continue;
    errors.push({
      kind: "oversized-file", file: rel,
      detail: `${rel} has ${bytes} bytes, over the limit of ${MAX_I18N_FILE_BYTES}. ${
        plan.files.has(rel) ? `Move a prefix to another domain in ${DOMAIN_TABLE_REL}` : "Split it by topic"}`,
    });
  }
  return errors;
}

/**
 * Find keys that two copy tables, or a copy table and a domain module, both define. The later spread
 * would win, so moving a key or adding a table could then change a text. Keep each key’s source
 * for diagnostics without loading other modules or calling unrelated exports.
 */
export async function inspectCopyTables(repoRoot: string, plan: LocaleLayoutPlan): Promise<{
  errors: LayoutError[];
  keyFiles: LocaleLayoutPlan["keyFiles"];
}> {
  const keyFiles: LocaleLayoutPlan["keyFiles"] = new Map();
  const copySources = copySourceLookup(repoRoot);
  const errors = new Map<string, LayoutError>();
  for (const locale of GUI_LOCALES) {
    const owners = new Map(plan.keyFiles.get(locale) ?? []);
    keyFiles.set(locale, owners);
    for (const { callee, specifier } of plan.copyTables) {
      const path = join(repoRoot, I18N_REL, `${specifier}.ts`);
      const wrapper = normalizeRel(repoRoot, path);
      const definitions = copySources(path, callee);
      const mod = (await import(pathToFileURL(path).href)) as Record<string, (locale: GuiLocale) => Record<string, string>>;
      for (const key of Object.keys(mod[callee]!(locale))) {
        const file = definitions.get(key) ?? wrapper;
        const owner = owners.get(key);
        if (owner === undefined) owners.set(key, file);
        else if (!errors.has(key)) {
          errors.set(key, {
            kind: "duplicate-key", file, key, detail: `"${key}" is defined in both ${owner} and ${file} (${callee})`,
          });
        }
      }
    }
  }
  return { errors: [...errors.values()], keyFiles };
}

/**
 * Read the planned text back and require every key of every locale in the module it was planned
 * for, with the value it had, before a file is touched.
 */
function assertPlanKeepsEveryKey(repoRoot: string, plan: LocaleLayoutPlan): void {
  for (const [locale, keys] of plan.keys) {
    const rendered = new Map<string, string>();
    for (const [rel, text] of plan.files) {
      const match = new RegExp(`^${I18N_REL}/locales/${locale}/([a-z0-9-]+)\.ts$`).exec(rel);
      if (!match) continue;
      for (const entry of parseCatalog(repoRoot, rel, text, domainExportName(match[1]!), []).entries) {
        if (rendered.has(entry.key) || plan.keyFiles.get(locale)?.get(entry.key) !== rel) {
          throw new Error(`i18n layout would misplace "${entry.key}" (${locale}). Nothing was written.`);
        }
        rendered.set(entry.key, entry.literal);
      }
    }
    for (const [key, literal] of keys) {
      if (rendered.get(key) !== literal) {
        throw new Error(`i18n layout would lose or change "${key}" (${locale}). Nothing was written.`);
      }
    }
    if (rendered.size !== keys.size) throw new Error(`i18n layout would add keys to ${locale}. Nothing was written.`);
  }
}

/**
 * Move a file to a path that must be free. A hard link appears complete or not at all and fails with
 * EEXIST when the path is taken, which a rename would replace.
 */
function moveWithoutReplacing(from: string, to: string): void {
  linkSync(from, to);
  unlinkSync(from);
}

/**
 * Write the plan and return the paths it changed. Nothing is written while a blocking problem exists.
 *
 * All new text is first written to a work directory. Then each original is moved there and compared
 * with the text that was planned from, and the new files are moved in without replacing anything. A file
 * that somebody saves meanwhile is therefore either noticed or left alone. An error undoes the run in
 * the same way. If such a file is in the way, or if the run is killed, the work directory keeps the
 * originals, and the next run stops with instructions. As with `git checkout` or a formatter, a program
 * that keeps a file open from before the run and writes to it afterwards writes to the replaced file.
 *
 * `moveIn` exists so that a test can make one move fail. It creates the whole file or throws.
 */
export function writeLocaleLayout(
  repoRoot: string,
  plan: LocaleLayoutPlan,
  moveIn: (from: string, to: string) => void = moveWithoutReplacing,
): string[] {
  if (plan.blocking.length > 0) return [];
  assertPlanKeepsEveryKey(repoRoot, plan);
  const writes = [...plan.files].filter(([rel, text]) => plan.sources.get(rel) !== text);
  if (writes.length + plan.stale.length === 0) return [];

  const absolute = (rel: string) => join(repoRoot, rel);
  const work = absolute(WORK_REL);
  const inWork = (kind: "original" | "staged" | "ready" | "undone", rel: string) => join(work, kind, rel.slice(I18N_REL.length + 1));
  const originals = [...writes.map(([rel]) => rel).filter(rel => plan.sources.has(rel)), ...plan.stale];
  const isUnchanged = (path: string, rel: string) => readNormalized(path) === plan.sources.get(rel);
  const changedMeanwhile = (rel: string) => new Error(`${rel} changed while --fix-layout was running. Run it again`);

  try {
    mkdirSync(work);
  } catch (error) {
    // Not ours, so it must stay as it is.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(RECOVERY);
    throw error;
  }
  // Renamed first: a run killed while deleting must not leave half of the originals under the old name.
  const discardWork = () => {
    const finished = `${work}-finished-${process.pid}`;
    renameSync(work, finished);
    rmSync(finished, { recursive: true, force: true });
  };
  const movedAway: string[] = [];
  const written: Array<[rel: string, text: string]> = [];
  try {
    for (const rel of plan.sources.keys()) {
      if (!existsSync(absolute(rel)) || !isUnchanged(absolute(rel), rel)) throw changedMeanwhile(rel);
    }
    for (const [rel, text] of writes) {
      // `ready` is moved into place, and `staged` stays to recognise it by after a killed run.
      for (const kind of ["staged", "ready"] as const) {
        mkdirSync(dirname(inWork(kind, rel)), { recursive: true });
        writeFileSync(inWork(kind, rel), text, "utf8");
      }
    }
    try {
      writeFileSync(join(work, "link-test"), "");
      moveWithoutReplacing(join(work, "link-test"), join(work, "link-test-moved"));
    } catch (error) {
      throw new Error("--fix-layout needs a file system with hard links. Nothing was written", { cause: error });
    }

    for (const rel of originals) {
      mkdirSync(dirname(inWork("original", rel)), { recursive: true });
      renameSync(absolute(rel), inWork("original", rel));
      movedAway.push(rel);
      if (!isUnchanged(inWork("original", rel), rel)) throw changedMeanwhile(rel);
    }
    for (const [rel, text] of writes) {
      mkdirSync(dirname(absolute(rel)), { recursive: true });
      moveIn(inWork("ready", rel), absolute(rel));
      written.push([rel, text]);
    }
    for (const rel of originals) {
      if (!isUnchanged(inWork("original", rel), rel)) throw changedMeanwhile(rel);
    }
  } catch (error) {
    const kept = new Set<string>();
    const putBack = (kind: "original" | "undone", rel: string) => {
      try {
        moveWithoutReplacing(inWork(kind, rel), absolute(rel));
      } catch (failure) {
        if ((failure as NodeJS.ErrnoException).code !== "EEXIST") throw failure;
        kept.add(rel);
      }
    };
    for (const [rel, text] of written) {
      if (!existsSync(absolute(rel))) continue;
      // Move it away first and look at it then, so that a save cannot slip in between.
      mkdirSync(dirname(inWork("undone", rel)), { recursive: true });
      renameSync(absolute(rel), inWork("undone", rel));
      if (readNormalized(inWork("undone", rel)) === text) continue;
      kept.add(rel);
      putBack("undone", rel);
    }
    for (const rel of movedAway) if (!kept.has(rel)) putBack("original", rel);
    if (kept.size > 0) {
      throw new Error(
        `--fix-layout stopped, and these files were saved by something else meanwhile: ${[...kept].join(", ")}. ` +
        `They were left alone. Their originals are in ${WORK_REL}/original, and an earlier save, if there was one, is in ` +
        `${WORK_REL}/undone. Merge them, then delete ${WORK_REL}`,
        { cause: error },
      );
    }
    discardWork();
    throw error;
  }
  discardWork();
  return [...writes.map(([rel]) => rel), ...plan.stale];
}

/** Plan and write the layout, unless a check that has to run the copy tables finds a clash. */
export async function fixLocaleLayout(
  repoRoot: string,
  options: LocaleLayoutOptions = {},
): Promise<{ plan: LocaleLayoutPlan; changed: string[] }> {
  const plan = planLocaleLayout(repoRoot, options);
  if (plan.blocking.length === 0) plan.blocking.push(...(await inspectCopyTables(repoRoot, plan)).errors);
  return { plan, changed: writeLocaleLayout(repoRoot, plan) };
}
