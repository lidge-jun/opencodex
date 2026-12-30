import { resolve } from "node:path";
import { DEFAULT_REPO_ROOT } from "./lib/i18n-layout";
import { runCatalogChecks } from "./lib/i18n-catalogs";
import { compareWithRef, type CompareRefResult } from "./lib/i18n-compare-ref";
import type { LocaleDomainTable } from "./lib/i18n-domains";
import { fixLocaleLayout } from "./lib/i18n-locale-files";
import {
  runHardcodedUiChecks,
  writeShrunkHardcodedBaseline,
} from "./lib/i18n-hardcoded";

export interface CheckI18nOptions {
  rootDir?: string;
  json?: boolean;
  shrinkHardcodedBaseline?: boolean;
  initHardcodedBaseline?: boolean;
  /** Move every locale key to its domain module and rewrite the entry files before checking. */
  fixLayout?: boolean;
  /** Also require every key and value to equal those at this git ref. */
  compareRef?: string;
  /** Domain table to use in place of the repository's, for tests. */
  domains?: LocaleDomainTable;
}

export async function runCheckI18n(options: CheckI18nOptions = {}) {
  const started = performance.now();
  const rootDir = options.rootDir ? resolve(options.rootDir) : DEFAULT_REPO_ROOT;

  // Before a catalog is imported, so that the checks below load the rewritten modules.
  const layoutFixed = options.fixLayout
    ? (await fixLocaleLayout(rootDir, { domains: options.domains })).changed
    : [];
  const catalog = await runCatalogChecks(rootDir, { domains: options.domains });
  const comparison: CompareRefResult | null = options.compareRef === undefined
    ? null
    : await compareWithRef(rootDir, options.compareRef);
  let hardcoded = runHardcodedUiChecks(rootDir);

  if (options.shrinkHardcodedBaseline || options.initHardcodedBaseline) {
    const next = writeShrunkHardcodedBaseline(rootDir, hardcoded.countsByFile, {
      initializeIfMissing: Boolean(options.initHardcodedBaseline),
    });
    hardcoded = runHardcodedUiChecks(rootDir, { baseline: next });
  }

  const elapsedMs = Math.round(performance.now() - started);
  const ok =
    catalog.catalogErrors.length === 0 &&
    catalog.untranslated.length === 0 &&
    catalog.referenceErrors.length === 0 &&
    hardcoded.regressions.length === 0 &&
    (comparison === null || comparison.differences === 0);

  return {
    ok,
    elapsedMs,
    summary: {
      ...catalog.stats,
      catalogErrors: catalog.catalogErrors.length,
      untranslated: catalog.untranslated.length,
      referenceErrors: catalog.referenceErrors.length,
      hardcodedScannedFiles: hardcoded.scannedFiles,
      hardcodedTotalFindings: hardcoded.findings.length,
      hardcodedRegressions: hardcoded.regressions.length,
      hardcodedShrankFiles: hardcoded.shrankFiles.length,
    },
    untranslated: catalog.untranslated,
    catalogErrors: catalog.catalogErrors,
    referenceErrors: catalog.referenceErrors,
    hardcodedRegressions: hardcoded.regressions,
    layoutFixed,
    comparison,
  };
}

const USAGE = `Usage: bun run check:i18n [options]
  --fix-layout                 move locale keys to their domain modules, then check
  --compare-ref <git-ref>      also fail on any key or value that differs from the ref, not on
                               changes to code that formats texts (runs the ref's dashboard code)
  --json                       print the report as JSON
  --root <dir>                 check another checkout
  --shrink-hardcoded-baseline  lower the hardcoded-text baseline to the current counts
  --init-hardcoded-baseline    create that baseline when it is missing`;

/** Unknown options are an error: a mistyped --compare-ref must not pass as a plain check. */
export function parseArgs(argv: string[]): CheckI18nOptions {
  const opts: CheckI18nOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const argument = argv[i]!;
    const equals = argument.indexOf("=");
    const name = equals < 0 ? argument : argument.slice(0, equals);
    const inline = equals < 0 ? undefined : argument.slice(equals + 1);
    const value = (): string => {
      const next = inline ?? argv[++i];
      if (!next || next.startsWith("-")) throw new Error(`${name} needs a value`);
      return next;
    };
    if (name === "--root") opts.rootDir = value();
    else if (name === "--compare-ref") opts.compareRef = value();
    else if (argument === "--json") opts.json = true;
    else if (argument === "--fix-layout") opts.fixLayout = true;
    else if (argument === "--shrink-hardcoded-baseline") opts.shrinkHardcodedBaseline = true;
    else if (argument === "--init-hardcoded-baseline") opts.initHardcodedBaseline = true;
    else throw new Error(`Unknown option ${argument}`);
  }
  return opts;
}

function printComparison(comparison: CompareRefResult): void {
  const print = comparison.differences === 0 ? console.log : console.error;
  print(`Compared with ${comparison.ref} (${comparison.commit}):`);
  for (const row of comparison.comparisons) {
    print(
      `  ${row.table} ${row.locale}: ${row.keys} keys, ${row.added.length} added, ${row.removed.length} removed, ${row.changed.length} changed`,
    );
    const details = [
      ...row.added.map(key => `    + ${key}`),
      ...row.removed.map(key => `    - ${key}`),
      ...row.changed.map(({ key, before, after }) => `    ~ ${key}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`),
    ];
    for (const line of details.slice(0, 20)) print(line);
    if (details.length > 20) print(`    ... and ${details.length - 20} more (use --json for full list)`);
  }
}

if (import.meta.main) {
  let opts: CheckI18nOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : error}\n\n${USAGE}`);
    process.exit(2);
  }
  const report = await runCheckI18n(opts);

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }

  if (report.layoutFixed.length > 0) {
    console.log(`Rewrote ${report.layoutFixed.length} locale file(s).`);
  }
  if (report.comparison) printComparison(report.comparison);

  if (report.ok) {
    console.log(
      `i18n check passed in ${report.elapsedMs}ms (${report.summary.guiLocales} locales, ${report.summary.guiKeys} keys, ${report.summary.sidecarFiles} sidecars, ${report.summary.docsDataFiles} docs tables, ${report.summary.tReferencesChecked} t() refs, ${report.summary.hardcodedScannedFiles} TSX files, 0 untranslated).`,
    );
    if (report.summary.hardcodedShrankFiles > 0) {
      console.log(
        `Tip: ${report.summary.hardcodedShrankFiles} file(s) shrank below their hardcoded-UI baseline. Run \`bun scripts/check-i18n.ts --shrink-hardcoded-baseline\` to lock in the reduction.`,
      );
    }
    process.exit(0);
  }

  console.error(`i18n check failed in ${report.elapsedMs}ms:`);
  if (report.catalogErrors.length > 0) {
    console.error(`\nCatalog errors (${report.catalogErrors.length}):`);
    for (const err of report.catalogErrors.slice(0, 40)) {
      console.error(`  [${err.kind}] ${err.file} (${err.locale ?? "-"}) ${err.key}: ${err.detail}`);
    }
    if (report.catalogErrors.length > 40) {
      console.error(`  ... and ${report.catalogErrors.length - 40} more`);
    }
  }
  if (report.referenceErrors.length > 0) {
    console.error(`\nInvalid t()/<Trans> references (${report.referenceErrors.length}):`);
    for (const err of report.referenceErrors.slice(0, 40)) {
      console.error(`  ${err.detail}`);
    }
  }
  if (report.untranslated.length > 0) {
    const byLocale = new Map<string, number>();
    for (const item of report.untranslated) {
      byLocale.set(item.locale, (byLocale.get(item.locale) ?? 0) + 1);
    }
    const breakdown = [...byLocale.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([loc, count]) => `${loc}=${count}`)
      .join(", ");
    console.error(`\nUntranslated strings (${report.untranslated.length}: ${breakdown}):`);
    for (const item of report.untranslated.slice(0, 40)) {
      console.error(`  [${item.locale}] ${item.file} :: ${item.key} = ${JSON.stringify(item.enValue)}`);
    }
    if (report.untranslated.length > 40) {
      console.error(`  ... and ${report.untranslated.length - 40} more (use --json for full list)`);
    }
  }
  if (report.hardcodedRegressions.length > 0) {
    console.error(`\nHardcoded UI text regressions (${report.hardcodedRegressions.length} file(s)):`);
    for (const reg of report.hardcodedRegressions) {
      console.error(`  ${reg.file}: ${reg.actual} > baseline ${reg.baseline}`);
      for (const sample of reg.samples.slice(0, 5)) {
        console.error(
          `    L${sample.line}:${sample.column} [${sample.kind}${sample.prop ? `:${sample.prop}` : ""}] ${JSON.stringify(sample.snippet)}`,
        );
      }
    }
  }
  process.exit(1);
}
