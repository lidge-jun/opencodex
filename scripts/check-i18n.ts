import { resolve } from "node:path";
import { DEFAULT_REPO_ROOT } from "./lib/i18n-layout";
import { runCatalogChecks } from "./lib/i18n-catalogs";
import {
  runHardcodedUiChecks,
  writeShrunkHardcodedBaseline,
} from "./lib/i18n-hardcoded";

export interface CheckI18nOptions {
  rootDir?: string;
  json?: boolean;
  includeClassic?: boolean;
  shrinkHardcodedBaseline?: boolean;
  initHardcodedBaseline?: boolean;
}

export async function runCheckI18n(options: CheckI18nOptions = {}) {
  const started = performance.now();
  const rootDir = options.rootDir ? resolve(options.rootDir) : DEFAULT_REPO_ROOT;

  const catalog = await runCatalogChecks(rootDir);
  let hardcoded = runHardcodedUiChecks(rootDir, {
    includeClassic: options.includeClassic,
  });

  if (options.shrinkHardcodedBaseline || options.initHardcodedBaseline) {
    const next = writeShrunkHardcodedBaseline(rootDir, hardcoded.countsByFile, {
      initializeIfMissing: Boolean(options.initHardcodedBaseline),
      includeClassic: Boolean(options.includeClassic),
    });
    hardcoded = runHardcodedUiChecks(rootDir, {
      includeClassic: options.includeClassic,
      baseline: next,
    });
  }

  const elapsedMs = Math.round(performance.now() - started);
  const ok =
    catalog.catalogErrors.length === 0 &&
    catalog.untranslated.length === 0 &&
    catalog.referenceErrors.length === 0 &&
    hardcoded.regressions.length === 0;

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
  };
}

function parseArgs(argv: string[]): CheckI18nOptions {
  const opts: CheckI18nOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") opts.json = true;
    else if (arg === "--include-classic") opts.includeClassic = true;
    else if (arg === "--shrink-hardcoded-baseline") opts.shrinkHardcodedBaseline = true;
    else if (arg === "--init-hardcoded-baseline") opts.initHardcodedBaseline = true;
    else if (arg === "--root" && argv[i + 1]) {
      opts.rootDir = argv[++i];
    }
  }
  return opts;
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runCheckI18n(opts);

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  }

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
