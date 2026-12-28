import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_REPO_ROOT,
  extractPlaceholders,
  GUI_LOCALES,
  isSharedUntranslatableValue,
  loadTypeScript,
  NON_ENGLISH_GUI_LOCALES,
  normalizeRel,
  walkFiles,
  type GuiLocale,
  type TsNode,
  type TsSourceFile,
} from "./i18n-layout";

export interface CatalogError {
  kind:
    | "missing-key"
    | "extra-key"
    | "empty-value"
    | "duplicate-key"
    | "placeholder-mismatch"
    | "spread-locale-mismatch"
    | "metadata-mismatch"
    | "invalid-t-reference";
  file: string;
  locale?: string;
  key: string;
  detail: string;
}

export interface UntranslatedEntry {
  locale: string;
  file: string;
  key: string;
  enValue: string;
  currentValue: string;
}

export interface CatalogCheckResult {
  catalogErrors: CatalogError[];
  untranslated: UntranslatedEntry[];
  referenceErrors: CatalogError[];
  stats: {
    guiLocales: number;
    guiKeys: number;
    sidecarFiles: number;
    docsDataFiles: number;
    tReferencesChecked: number;
  };
}

/**
 * Inspect a GUI locale file AST for duplicate keys, spread locale mismatches, and direct key ownership.
 */
function inspectLocaleSourceAst(
  repoRoot: string,
  locale: GuiLocale,
  errors: CatalogError[],
): Set<string> {
  const ts = loadTypeScript(repoRoot);
  const absPath = join(repoRoot, "gui/src/i18n", `${locale}.ts`);
  const relPath = normalizeRel(repoRoot, absPath);
  const directKeys = new Set<string>();
  if (!existsSync(absPath)) {
    errors.push({
      kind: "missing-key",
      file: relPath,
      locale,
      key: "<file>",
      detail: `Missing locale catalog file ${relPath}`,
    });
    return directKeys;
  }

  const text = readFileSync(absPath, "utf8");
  const sf = ts.createSourceFile(absPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const seen = new Set<string>();
  const visit = (node: TsNode): void => {
    if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name)) {
      const key = node.name.text;
      if (seen.has(key)) {
        errors.push({
          kind: "duplicate-key",
          file: relPath,
          locale,
          key,
          detail: `Duplicate key "${key}" in ${relPath}`,
        });
      } else {
        seen.add(key);
        directKeys.add(key);
      }
    } else if (ts.isSpreadAssignment(node) && ts.isCallExpression(node.expression)) {
      const arg0 = node.expression.arguments[0];
      if (arg0 && ts.isStringLiteral(arg0) && arg0.text !== locale) {
        const callee = ts.isIdentifier(node.expression.expression)
          ? node.expression.expression.text
          : "<spread>";
        errors.push({
          kind: "spread-locale-mismatch",
          file: relPath,
          locale,
          key: callee,
          detail: `${callee}("${arg0.text}") in ${relPath} should pass "${locale}"`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return directKeys;
}

/**
 * Build a key -> relative sidecar file path map by inspecting every `*-copy.ts` under `gui/src/i18n/`.
 */
async function loadSidecarKeyOwners(repoRoot: string): Promise<{
  keyOwners: Map<string, string>;
  sidecarCount: number;
}> {
  const i18nDir = join(repoRoot, "gui/src/i18n");
  const sidecars = walkFiles(
    i18nDir,
    p => p.endsWith("-copy.ts") && !p.endsWith("native-main-copy.ts") && !p.endsWith("native-main-error-copy.ts"),
  );
  const keyOwners = new Map<string, string>();
  for (const file of sidecars) {
    const rel = normalizeRel(repoRoot, file);
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    for (const exported of Object.values(mod)) {
      if (typeof exported !== "function") continue;
      try {
        const sample = (exported as (loc: GuiLocale) => Record<string, string>)("en");
        if (sample && typeof sample === "object") {
          for (const key of Object.keys(sample)) {
            if (!keyOwners.has(key)) keyOwners.set(key, rel);
          }
        }
      } catch {
        // non-locale helper function
      }
    }
  }
  return { keyOwners, sidecarCount: sidecars.length };
}

function compareDictionary(params: {
  enDict: Record<string, string>;
  locale: string;
  localeDict: Record<string, string>;
  resolveFile: (key: string) => string;
  errors: CatalogError[];
  untranslated: UntranslatedEntry[];
  skipUntranslatedForKey?: (key: string, enValue: string) => boolean;
}): void {
  const { enDict, locale, localeDict, resolveFile, errors, untranslated, skipUntranslatedForKey } = params;
  const enKeys = new Set(Object.keys(enDict));

  for (const key of Object.keys(enDict)) {
    const enValue = enDict[key]!;
    const file = resolveFile(key);
    if (!Object.hasOwn(localeDict, key)) {
      errors.push({
        kind: "missing-key",
        file,
        locale,
        key,
        detail: `Missing key "${key}" for locale "${locale}"`,
      });
      continue;
    }
    const value = localeDict[key];
    if (typeof value !== "string" || !value.trim()) {
      errors.push({
        kind: "empty-value",
        file,
        locale,
        key,
        detail: `Empty value for "${key}" in locale "${locale}"`,
      });
      continue;
    }
    const expectedPh = extractPlaceholders(enValue);
    const actualPh = extractPlaceholders(value);
    if (
      expectedPh.length !== actualPh.length ||
      expectedPh.some((token, idx) => token !== actualPh[idx])
    ) {
      errors.push({
        kind: "placeholder-mismatch",
        file,
        locale,
        key,
        detail: `Placeholders differ for "${key}" (${locale}): expected [${expectedPh.join(", ")}], got [${actualPh.join(", ")}]`,
      });
    }
    if (
      value === enValue &&
      !isSharedUntranslatableValue(enValue) &&
      !skipUntranslatedForKey?.(key, enValue)
    ) {
      untranslated.push({
        locale,
        file,
        key,
        enValue,
        currentValue: value,
      });
    }
  }

  for (const key of Object.keys(localeDict)) {
    if (!enKeys.has(key)) {
      errors.push({
        kind: "extra-key",
        file: resolveFile(key),
        locale,
        key,
        detail: `Extra key "${key}" in locale "${locale}" not present in English`,
      });
    }
  }
}

/** Check `gui/src/status-codes.ts` AST to ensure all 12 locales exist, are non-empty, and translated. */
function checkStatusCodes(
  repoRoot: string,
  errors: CatalogError[],
  untranslated: UntranslatedEntry[],
): void {
  const absPath = join(repoRoot, "gui/src/status-codes.ts");
  if (!existsSync(absPath)) return;
  const relPath = normalizeRel(repoRoot, absPath);
  const ts = loadTypeScript(repoRoot);
  const sf = ts.createSourceFile(absPath, readFileSync(absPath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const propName = (node: TsNode): string | null => {
    if (ts.isIdentifier(node)) return node.text;
    if (ts.isStringLiteral(node)) return node.text;
    // Numeric literal
    const text = sf.text.slice(node.getStart(sf), node.end).trim();
    return /^\d+$/.test(text) ? text : null;
  };

  const readInfoObj = (obj: TsNode): { label?: string; description?: string } => {
    const out: { label?: string; description?: string } = {};
    if (!ts.isObjectLiteralExpression(obj)) return out;
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = propName(prop.name);
      if ((key === "label" || key === "description") && ts.isStringLiteralLike(prop.initializer)) {
        out[key] = prop.initializer.text;
      }
    }
    return out;
  };

  const inspectTable = (tableName: string, obj: TsNode) => {
    if (!ts.isObjectLiteralExpression(obj)) return;
    for (const entry of obj.properties) {
      if (!ts.isPropertyAssignment(entry) || !ts.isObjectLiteralExpression(entry.initializer)) continue;
      const entryKey = propName(entry.name) ?? "<entry>";
      const byLocale = new Map<string, { label?: string; description?: string }>();
      for (const locProp of entry.initializer.properties) {
        if (!ts.isPropertyAssignment(locProp)) continue;
        const loc = propName(locProp.name);
        if (loc) byLocale.set(loc, readInfoObj(locProp.initializer));
      }
      const enInfo = byLocale.get("en");
      if (!enInfo?.label?.trim() || !enInfo?.description?.trim()) {
        errors.push({
          kind: "empty-value",
          file: relPath,
          locale: "en",
          key: `${tableName}.${entryKey}`,
          detail: `Missing English label/description for ${tableName}.${entryKey}`,
        });
        continue;
      }
      for (const locale of NON_ENGLISH_GUI_LOCALES) {
        const info = byLocale.get(locale);
        if (!info) {
          errors.push({
            kind: "missing-key",
            file: relPath,
            locale,
            key: `${tableName}.${entryKey}`,
            detail: `Missing ${locale} entry for ${tableName}.${entryKey}`,
          });
          continue;
        }
        for (const field of ["label", "description"] as const) {
          const val = info[field] ?? "";
          const enVal = enInfo[field]!;
          if (!val.trim()) {
            errors.push({
              kind: "empty-value",
              file: relPath,
              locale,
              key: `${tableName}.${entryKey}.${field}`,
              detail: `Empty ${field} for ${tableName}.${entryKey} (${locale})`,
            });
          } else if (val === enVal && !isSharedUntranslatableValue(enVal)) {
            untranslated.push({
              locale,
              file: relPath,
              key: `${tableName}.${entryKey}.${field}`,
              enValue: enVal,
              currentValue: val,
            });
          }
        }
      }
    }
  };

  const visit = (node: TsNode): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (node.name.text === "STATUS_CODES" || node.name.text === "GENERIC_STATUS") {
        inspectTable(node.name.text, node.initializer);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/** Check `docs-site/src/data/*-i18n.ts` tables for parity, placeholders, and untranslated prose. */
async function checkDocsDataI18n(
  repoRoot: string,
  errors: CatalogError[],
  untranslated: UntranslatedEntry[],
): Promise<number> {
  const dataDir = join(repoRoot, "docs-site/src/data");
  if (!existsSync(dataDir)) return 0;

  const targets: Array<{
    rel: string;
    exportName: string;
    skipUntranslated?: (key: string, enVal: string) => boolean;
  }> = [
    {
      rel: "docs-site/src/data/frontier-i18n.ts",
      exportName: "FRONTIER_STRINGS",
      // Benchmark titles (e.g. "SWE-bench Verified", "Terminal-Bench 2.0") are canonical proper nouns.
      skipUntranslated: key => key.endsWith(".title"),
    },
    {
      rel: "docs-site/src/data/telemetry-dashboard-i18n.ts",
      exportName: "TELEMETRY_DASHBOARD_STRINGS",
    },
    {
      rel: "docs-site/src/data/telemetry-leaderboard-i18n.ts",
      exportName: "TELEMETRY_LEADERBOARD_STRINGS",
    },
  ];

  let checked = 0;
  for (const target of targets) {
    const abs = join(repoRoot, target.rel);
    if (!existsSync(abs)) continue;
    checked++;
    const mod = (await import(pathToFileURL(abs).href)) as Record<string, unknown>;
    const table = mod[target.exportName] as Record<string, Record<string, string>> | undefined;
    if (!table || !table.en) {
      errors.push({
        kind: "missing-key",
        file: target.rel,
        key: target.exportName,
        detail: `Expected exported map ${target.exportName} with an "en" locale in ${target.rel}`,
      });
      continue;
    }
    for (const [locale, dict] of Object.entries(table)) {
      if (locale === "en") continue;
      compareDictionary({
        enDict: table.en,
        locale,
        localeDict: dict,
        resolveFile: () => target.rel,
        errors,
        untranslated,
        skipUntranslatedForKey: target.skipUntranslated,
      });
    }
  }
  return checked;
}

/** Verify every static `t("key")` call and `<Trans k="key" />` prop under `gui/src/` resolves in `en`. */
function checkTReferences(
  repoRoot: string,
  validKeys: ReadonlySet<string>,
  errors: CatalogError[],
): number {
  const guiSrc = join(repoRoot, "gui/src");
  if (!existsSync(guiSrc)) return 0;
  const ts = loadTypeScript(repoRoot);
  const files = walkFiles(
    guiSrc,
    p => /\.(?:ts|tsx)$/.test(p) && !p.includes(`${join("gui", "src", "i18n")}`) && !p.endsWith(".test.ts") && !p.endsWith(".test.tsx"),
  );

  let checked = 0;
  for (const file of files) {
    const rel = normalizeRel(repoRoot, file);
    if (rel.startsWith("gui/src/i18n/")) continue;
    const text = readFileSync(file, "utf8");
    // Fast pre-filter: skip files that never invoke `t(` or `<Trans`
    if (!text.includes("t(") && !text.includes("<Trans")) continue;

    const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind) as TsSourceFile;

    const checkKey = (key: string, node: TsNode) => {
      checked++;
      if (!validKeys.has(key)) {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        errors.push({
          kind: "invalid-t-reference",
          file: rel,
          key,
          detail: `${rel}:${pos.line + 1}:${pos.character + 1} references unknown i18n key "${key}"`,
        });
      }
    };

    const visit = (node: TsNode): void => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const isDirectT = ts.isIdentifier(callee) && callee.text === "t";
        if (isDirectT && node.arguments.length >= 1) {
          const arg0 = node.arguments[0]!;
          if (ts.isStringLiteralLike(arg0)) {
            // Skip nativeMainTranslator local t() calls (`nativeMain.*` keys live in native-main-translations.ts)
            if (!arg0.text.startsWith("nativeMain.")) {
              checkKey(arg0.text, arg0);
            }
          }
        }
      } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        if (ts.isIdentifier(node.tagName) && node.tagName.text === "Trans") {
          for (const attr of node.attributes.properties) {
            if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name) || attr.name.text !== "k") continue;
            const init = attr.initializer;
            if (!init) continue;
            if (ts.isStringLiteral(init)) {
              checkKey(init.text, init);
            } else if (ts.isJsxExpression(init) && init.expression && ts.isStringLiteralLike(init.expression)) {
              checkKey(init.expression.text, init.expression);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return checked;
}

export async function runCatalogChecks(repoRoot = DEFAULT_REPO_ROOT): Promise<CatalogCheckResult> {
  const catalogErrors: CatalogError[] = [];
  const untranslated: UntranslatedEntry[] = [];
  const referenceErrors: CatalogError[] = [];

  const i18nDir = join(repoRoot, "gui/src/i18n");
  let guiKeys = 0;
  let sidecarFiles = 0;
  let tReferencesChecked = 0;

  if (existsSync(join(i18nDir, "en.ts"))) {
    // 1. AST source checks on all 12 locale files (duplicates, spread locale arg, direct ownership)
    const directKeyMap = new Map<GuiLocale, Set<string>>();
    for (const locale of GUI_LOCALES) {
      directKeyMap.set(locale, inspectLocaleSourceAst(repoRoot, locale, catalogErrors));
    }

    // 2. Load sidecar key ownership map
    const sidecarInfo = await loadSidecarKeyOwners(repoRoot);
    sidecarFiles = sidecarInfo.sidecarCount;

    // 3. Load base locale exports (NOT overlaid by LAB_CATALOG_OVERRIDES, so masked lab.* keys surface!)
    const baseExports = new Map<GuiLocale, Record<string, string>>();
    for (const locale of GUI_LOCALES) {
      const modPath = join(i18nDir, `${locale}.ts`);
      if (!existsSync(modPath)) continue;
      const mod = (await import(pathToFileURL(modPath).href)) as Record<string, unknown>;
      const exportKey = locale === "zh-TW" ? "zhTW" : locale;
      const dict = mod[exportKey] as Record<string, string> | undefined;
      if (!dict) {
        catalogErrors.push({
          kind: "missing-key",
          file: normalizeRel(repoRoot, modPath),
          locale,
          key: exportKey,
          detail: `Expected export "${exportKey}" in ${normalizeRel(repoRoot, modPath)}`,
        });
        continue;
      }
      baseExports.set(locale, dict);
    }

    const enBase = baseExports.get("en");
    if (enBase) {
      const enKeys = Object.keys(enBase);
      guiKeys = enKeys.length;
      const validKeys = new Set(enKeys);

      // Check English for empty values
      for (const key of enKeys) {
        if (!enBase[key]?.trim()) {
          catalogErrors.push({
            kind: "empty-value",
            file: sidecarInfo.keyOwners.get(key) ?? "gui/src/i18n/en.ts",
            locale: "en",
            key,
            detail: `Empty English value for "${key}"`,
          });
        }
      }

      // Compare all 11 non-English base catalogs against English
      for (const locale of NON_ENGLISH_GUI_LOCALES) {
        const dict = baseExports.get(locale);
        if (!dict) continue;
        const directKeys = directKeyMap.get(locale) ?? new Set<string>();
        compareDictionary({
          enDict: enBase,
          locale,
          localeDict: dict,
          resolveFile: key =>
            directKeys.has(key)
              ? `gui/src/i18n/${locale}.ts`
              : (sidecarInfo.keyOwners.get(key) ?? `gui/src/i18n/${locale}.ts`),
          errors: catalogErrors,
          untranslated,
        });
      }

      // 4. Verify auxiliary GUI localization modules when present
      const labPath = join(i18nDir, "lab-translations.ts");
      if (existsSync(labPath)) {
        const labMod = (await import(pathToFileURL(labPath).href)) as {
          LAB_CATALOG_OVERRIDES: Record<GuiLocale, Record<string, string>>;
          labSupplement: (locale: GuiLocale, key: string) => string;
        };
        const enLab = labMod.LAB_CATALOG_OVERRIDES.en;
        for (const locale of NON_ENGLISH_GUI_LOCALES) {
          compareDictionary({
            enDict: enLab,
            locale,
            localeDict: labMod.LAB_CATALOG_OVERRIDES[locale],
            resolveFile: () => "gui/src/i18n/lab-translations.ts",
            errors: catalogErrors,
            untranslated,
          });
        }
      }

      const nativeMainPath = join(i18nDir, "native-main-translations.ts");
      if (existsSync(nativeMainPath)) {
        const nmMod = (await import(pathToFileURL(nativeMainPath).href)) as {
          NATIVE_MAIN_EN: Record<string, string>;
          NATIVE_MAIN_TRANSLATIONS: Record<GuiLocale, Record<string, string>>;
        };
        for (const locale of NON_ENGLISH_GUI_LOCALES) {
          compareDictionary({
            enDict: nmMod.NATIVE_MAIN_EN,
            locale,
            localeDict: nmMod.NATIVE_MAIN_TRANSLATIONS[locale],
            resolveFile: () => "gui/src/i18n/native-main-translations.ts",
            errors: catalogErrors,
            untranslated,
          });
        }
      }

      const routingCompatPath = join(i18nDir, "routing-compatibility-labels.ts");
      if (existsSync(routingCompatPath)) {
        const rcMod = (await import(pathToFileURL(routingCompatPath).href)) as {
          ROUTING_COMPATIBILITY_FIELD_LABELS: Record<GuiLocale, Record<string, string>>;
        };
        for (const locale of NON_ENGLISH_GUI_LOCALES) {
          compareDictionary({
            enDict: rcMod.ROUTING_COMPATIBILITY_FIELD_LABELS.en,
            locale,
            localeDict: rcMod.ROUTING_COMPATIBILITY_FIELD_LABELS[locale],
            resolveFile: () => "gui/src/i18n/routing-compatibility-labels.ts",
            errors: catalogErrors,
            untranslated,
          });
        }
      }

      // Verify loader static metadata stays synchronized with catalogs
      const loaderPath = join(i18nDir, "loader.ts");
      if (existsSync(loaderPath)) {
        const loaderMod = (await import(pathToFileURL(loaderPath).href)) as {
          LOCALE_NATIVE_NAMES: Record<GuiLocale, string>;
          LOCALE_UPTIME_UNITS: Record<GuiLocale, { day: string; hour: string; minute: string; second: string }>;
        };
        for (const locale of GUI_LOCALES) {
          const base = baseExports.get(locale);
          if (!base) continue;
          if (loaderMod.LOCALE_NATIVE_NAMES[locale] !== base["lang.nativeName"]) {
            catalogErrors.push({
              kind: "metadata-mismatch",
              file: "gui/src/i18n/loader.ts",
              locale,
              key: "lang.nativeName",
              detail: `LOCALE_NATIVE_NAMES["${locale}"] disagrees with ${locale}.ts["lang.nativeName"]`,
            });
          }
          const units = loaderMod.LOCALE_UPTIME_UNITS[locale];
          for (const [field, key] of [
            ["day", "uptime.day"],
            ["hour", "uptime.hour"],
            ["minute", "uptime.minute"],
            ["second", "uptime.second"],
          ] as const) {
            if (units?.[field] !== base[key]) {
              catalogErrors.push({
                kind: "metadata-mismatch",
                file: "gui/src/i18n/loader.ts",
                locale,
                key,
                detail: `LOCALE_UPTIME_UNITS["${locale}"].${field} disagrees with ${locale}.ts["${key}"]`,
              });
            }
          }
        }
      }

      // 5. Status codes
      checkStatusCodes(repoRoot, catalogErrors, untranslated);

      // 6. Static t(...) / <Trans k=... /> references
      tReferencesChecked = checkTReferences(repoRoot, validKeys, referenceErrors);
    }
  }

  // 7. docs-site/src/data/*-i18n.ts
  const docsDataFiles = await checkDocsDataI18n(repoRoot, catalogErrors, untranslated);

  return {
    catalogErrors,
    untranslated,
    referenceErrors,
    stats: {
      guiLocales: GUI_LOCALES.length,
      guiKeys,
      sidecarFiles,
      docsDataFiles,
      tReferencesChecked,
    },
  };
}
