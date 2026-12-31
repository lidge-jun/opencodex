/** Domain modules of the GUI locales: placement, --fix-layout and --compare-ref of check:i18n. */
import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, runCheckI18n } from "../../scripts/check-i18n";
import { compareWithRef } from "../../scripts/lib/i18n-compare-ref";
import { domainByPrefix, domainOfKey, LOCALE_DOMAINS } from "../../scripts/lib/i18n-domains";
import { copySourceLookup } from "../../scripts/lib/i18n-copy-sources";
import { GUI_LOCALES, loadTypeScript, localeExportName, type TsObjectLiteralExpression, walkFiles } from "../../scripts/lib/i18n-layout";
import {
  checkLocaleLayout,
  MAX_I18N_FILE_BYTES,
  planLocaleLayout,
  writeLocaleLayout,
} from "../../scripts/lib/i18n-locale-files";
import { fixtureGit } from "../helpers/git-fixture";
import {
  createI18nFixture,
  FIXTURE_DOMAINS,
  FIXTURE_ENGLISH,
  FIXTURE_TRANSLATIONS,
  writeFixtureFile,
  writeSingleFileLocale,
} from "../helpers/i18n-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const I18N = "gui/src/i18n";
const domains = FIXTURE_DOMAINS;
const roots: string[] = [];

afterEach(async () => {
  while (roots.length > 0) await removeTreeWithRetry(roots.pop()!);
});

function fixture(): string {
  const root = createI18nFixture();
  roots.push(root);
  return root;
}

function splitFixture(): string {
  const root = fixture();
  writeLocaleLayout(root, planLocaleLayout(root, { domains }));
  return root;
}

const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");

/** Every file under the i18n directory with its text, to prove that nothing was written. */
const snapshot = (root: string) =>
  Object.fromEntries(walkFiles(join(root, I18N), () => true).map(path => [path, readFileSync(path, "utf8")]));

function edit(root: string, path: string, from: string, to: string): void {
  const before = read(root, path);
  expect(before).toContain(from);
  writeFixtureFile(root, path, before.replace(from, () => to));
}

describe("--fix-layout", () => {
  test("moves single-file catalogs into domain modules without changing a literal", () => {
    const root = fixture();
    writeFixtureFile(root, `${I18N}/de.ts`, [
      "export const de = {",
      '  "action.save": "\\u00c4nderungen \\"speichern\\"",',
      "  // Shown after sign-in.",
      '  "greeting.hello": `Hallo {name}`,',
      "};",
      "",
    ].join("\n"));

    expect(checkLocaleLayout(root, planLocaleLayout(root, { domains })).map(error => error.kind)).toContain("layout-drift");
    const changed = writeLocaleLayout(root, planLocaleLayout(root, { domains }));
    expect(changed).toContain(`${I18N}/locales/de/first-page.ts`);

    // English order, the comment still above its key, and both literals exactly as they were written.
    expect(read(root, `${I18N}/locales/de/first-page.ts`)).toBe([
      'import type { firstPage as source } from "../en/first-page";',
      "",
      "export const firstPage: Record<keyof typeof source, string> = {",
      "  // Shown after sign-in.",
      '  "greeting.hello": `Hallo {name}`,',
      '  "action.save": "\\u00c4nderungen \\"speichern\\"",',
      "};",
      "",
    ].join("\n"));
    expect(read(root, `${I18N}/de.ts`)).not.toContain("Hallo");
    // A domain without keys gets no module.
    expect(existsSync(join(root, I18N, "locales/de/second-page.ts"))).toBe(false);

    const again = planLocaleLayout(root, { domains });
    expect(checkLocaleLayout(root, again)).toEqual([]);
    expect(writeLocaleLayout(root, again)).toEqual([]);
  });

  test("moves a key from the entry file or a wrong module to its domain, by the longest prefix", () => {
    const root = splitFixture();
    edit(root, `${I18N}/en.ts`, "  ...firstPage,\n", '  ...firstPage,\n  "other.note": "A note",\n');
    edit(root, `${I18N}/locales/en/first-page.ts`, "= {\n", '= {\n  "greeting.formal.hello": "Good day",\n');

    expect(checkLocaleLayout(root, planLocaleLayout(root, { domains })).length).toBeGreaterThan(0);
    writeLocaleLayout(root, planLocaleLayout(root, { domains }));
    const module = read(root, `${I18N}/locales/en/second-page.ts`);
    expect(module).toContain('"other.note": "A note"');
    expect(module).toContain('"greeting.formal.hello": "Good day"');
    expect(read(root, `${I18N}/en.ts`)).toContain("...secondPage,");
    expect(checkLocaleLayout(root, planLocaleLayout(root, { domains }))).toEqual([]);
  });

  test("keeps a key that English lacks, for the catalog check to report", async () => {
    const root = fixture();
    writeSingleFileLocale(root, "fr", { "other.extra": "Encore", ...FIXTURE_TRANSLATIONS.fr });
    const report = await runCheckI18n({ rootDir: root, domains, fixLayout: true });
    expect(read(root, `${I18N}/locales/fr/second-page.ts`)).toContain('"other.extra": "Encore"');
    expect(report.layoutFixed.length).toBeGreaterThan(0);
    expect(report.catalogErrors).toEqual([
      expect.objectContaining({ kind: "extra-key", locale: "fr", key: "other.extra" }),
    ]);
  });

  test("seeds missing keys from English only when asked", () => {
    const root = fixture();
    writeSingleFileLocale(root, "ja", { "greeting.hello": "こんにちは {name}" });
    writeLocaleLayout(root, planLocaleLayout(root, { domains }));
    expect(read(root, `${I18N}/locales/ja/first-page.ts`)).not.toContain("action.save");

    const plan = planLocaleLayout(root, { domains, seedMissingFromEnglish: true });
    expect(plan.seeded.get("ja")).toEqual(["action.save"]);
    expect(plan.seeded.get("ko")).toEqual([]);
    writeLocaleLayout(root, plan);
    expect(read(root, `${I18N}/locales/ja/first-page.ts`)).toContain('"action.save": "Save changes"');
  });

  const blocked: Array<[string, string, (root: string) => void]> = [
    ["a key defined twice", "duplicate-key", root =>
      edit(root, `${I18N}/ko.ts`, "  ...firstPage,\n", '  ...firstPage,\n  "action.save": "저장",\n')],
    ["a prefix without a domain", "unmapped-key", root =>
      edit(root, `${I18N}/en.ts`, "  ...firstPage,\n", '  ...firstPage,\n  "unknown.key": "Text",\n')],
    ["a computed value", "unreadable-source", root =>
      edit(root, `${I18N}/locales/de/first-page.ts`, '"Hallo {name}"', '"Hallo " + "{name}"')],
    ["keys outside the object literal", "unreadable-source", root =>
      writeFixtureFile(root, `${I18N}/de.ts`,
        'export const de = Object.assign({ "other.a": "Eins" }, { "other.b": "Zwei" });\n')],
    ["an export whose name only starts like the locale", "unreadable-source", root =>
      edit(root, `${I18N}/de.ts`, "export const de:", "export const deOld:")],
    ["a comment beside an entry", "unreadable-source", root =>
      edit(root, `${I18N}/locales/de/first-page.ts`, '"Hallo {name}",', '"Hallo {name}", // informal')],
    ["a comment before a comma", "unreadable-source", root =>
      edit(root, `${I18N}/locales/de/first-page.ts`, '"Hallo {name}",', '"Hallo {name}" /* informal */,')],
    ["a comment in an import", "unreadable-source", root =>
      edit(root, `${I18N}/de.ts`, "import {", "import { /* kept */")],
    ["a comment in an entry file", "unreadable-source", root =>
      edit(root, `${I18N}/de.ts`, "export const de", "// Reviewed by hand.\nexport const de")],
    ["other code in a module", "unreadable-source", root =>
      edit(root, `${I18N}/locales/de/first-page.ts`, "\nexport", "\nconst extra = 1;\nexport")],
    ["a file that is not a module", "unreadable-source", root =>
      writeFixtureFile(root, `${I18N}/locales/de/notes.txt`, "keep me")],
    ["a comment in an empty module", "unreadable-source", root =>
      writeFixtureFile(root, `${I18N}/locales/de/second-page.ts`, "export const secondPage = {\n  // Planned for spring.\n};\n")],
    ["an entry that shows the module of another locale", "unreadable-source", root =>
      edit(root, `${I18N}/de.ts`, "./locales/de/first-page", "./locales/en/first-page")],
    ["a copy table called for another locale", "spread-locale-mismatch", root => {
      writeFixtureFile(root, `${I18N}/extra-copy.ts`,
        'export const extraCopy = (locale: string): Record<string, string> => ({ "table.key": `Text ${locale}` });\n');
      edit(root, `${I18N}/en.ts`, "import {", 'import { extraCopy } from "./extra-copy";\nimport {');
      edit(root, `${I18N}/en.ts`, "  ...firstPage,", '  ...extraCopy("en"),\n  ...firstPage,');
      edit(root, `${I18N}/de.ts`, "import {", 'import { extraCopy } from "./extra-copy";\nimport {');
      edit(root, `${I18N}/de.ts`, "  ...firstPage,", '  ...extraCopy("en"),\n  ...firstPage,');
    }],
    ["to start over a killed run", "unreadable-source", root =>
      writeFixtureFile(root, `${I18N}/.layout-work/original/en.ts`, "export const en = {} as const;\n")],
  ];
  for (const [name, kind, change] of blocked) {
    test(`refuses ${name} and writes nothing`, () => {
      const root = splitFixture();
      change(root);
      const before = snapshot(root);
      const plan = planLocaleLayout(root, { domains });
      expect(plan.blocking.map(error => error.kind as string)).toContain(kind);
      expect(writeLocaleLayout(root, plan)).toEqual([]);
      expect(snapshot(root)).toEqual(before);
      expect(checkLocaleLayout(root, plan).length).toBeGreaterThan(0);
    });
  }

  // The key leaves first-page, which is written first, for second-page.
  const moved = { "first-page": ["greeting"], "second-page": ["action"] };

  test("puts every file back when a write fails part way", () => {
    const root = splitFixture();
    // A name that a temporary file might take belongs to the user as well.
    writeFixtureFile(root, `${I18N}/de.ts.tmp`, "user data");
    const before = snapshot(root);
    const plan = planLocaleLayout(root, { domains: moved });
    expect(plan.blocking).toEqual([]);
    let moves = 0;
    expect(() => writeLocaleLayout(root, plan, (from, to) => {
      if (to === join(root, I18N, "locales/es/second-page.ts")) throw new Error("disk is full");
      copyFileSync(from, to);
      moves += 1;
    })).toThrow("disk is full");
    expect(moves).toBeGreaterThan(0);
    expect(snapshot(root)).toEqual(before);

    writeLocaleLayout(root, planLocaleLayout(root, { domains: moved }));
    expect(read(root, `${I18N}/locales/es/second-page.ts`)).toContain('"action.save": "Guardar cambios"');
    expect(read(root, `${I18N}/de.ts.tmp`)).toBe("user data");
    expect(readdirSync(join(root, I18N)).filter(name => name.startsWith("."))).toEqual([]);
  });

  test("a file that appears at a new path is kept, and no partial file is left", () => {
    const root = splitFixture();
    const plan = planLocaleLayout(root, { domains: moved });
    const appeared = `${I18N}/locales/en/second-page.ts`;
    writeFixtureFile(root, appeared, "made by somebody else");
    const before = snapshot(root);
    // The real move refuses to replace it, and everything done until then is undone.
    expect(() => writeLocaleLayout(root, plan)).toThrow("EEXIST");
    expect(snapshot(root)).toEqual(before);
  });

  test("an undone run keeps a file that was saved after it had been written", () => {
    const root = splitFixture();
    const saved = `${I18N}/locales/en/second-page.ts`;
    const entry = read(root, `${I18N}/es.ts`);
    expect(() => writeLocaleLayout(root, planLocaleLayout(root, { domains: moved }), (from, to) => {
      if (to === join(root, I18N, "locales/es/second-page.ts")) {
        writeFixtureFile(root, saved, "saved by an editor");
        throw new Error("disk is full");
      }
      copyFileSync(from, to);
    })).toThrow(`saved by something else meanwhile: ${saved}`);
    expect(read(root, saved)).toBe("saved by an editor");
    // Everything else is back, and the next run says what to do.
    expect(read(root, `${I18N}/es.ts`)).toBe(entry);
    expect(read(root, `${I18N}/locales/es/first-page.ts`)).toContain('"action.save"');
    expect(planLocaleLayout(root, { domains: moved }).blocking[0]!.detail).toContain("undo it with these steps");
  });

  test("leaves another run's work directory and an edit made after planning alone", () => {
    const root = splitFixture();
    const plan = planLocaleLayout(root, { domains: moved });
    writeFixtureFile(root, `${I18N}/.layout-work/original/en.ts`, "the only copy");
    let before = snapshot(root);
    expect(() => writeLocaleLayout(root, plan)).toThrow("Another --fix-layout run is active or was killed");
    expect(snapshot(root)).toEqual(before);

    rmSync(join(root, I18N, ".layout-work"), { recursive: true });
    edit(root, `${I18N}/locales/fr/first-page.ts`, "Bonjour", "Salut");
    before = snapshot(root);
    expect(() => writeLocaleLayout(root, plan)).toThrow("changed while --fix-layout was running");
    expect(snapshot(root)).toEqual(before);
  });

  test("never replaces a file that is saved while it runs", () => {
    const root = splitFixture();
    const target = `${I18N}/locales/fr/first-page.ts`;
    const original = read(root, target);
    let saved = false;
    expect(() => writeLocaleLayout(root, planLocaleLayout(root, { domains: moved }), (from, to) => {
      // An editor saves the file in the moment between moving the original away and creating the new one.
      if (to === join(root, target)) {
        writeFixtureFile(root, target, "saved by an editor");
        saved = true;
      }
      if (existsSync(to)) throw new Error("EEXIST");
      copyFileSync(from, to);
    })).toThrow(`saved by something else meanwhile: ${target}`);
    expect(saved).toBe(true);
    expect(read(root, target)).toBe("saved by an editor");
    expect(read(root, `${I18N}/.layout-work/original/locales/fr/first-page.ts`)).toBe(original);
    expect(planLocaleLayout(root, { domains }).blocking.length).toBeGreaterThan(0);
  });

  test("a CRLF checkout has no drift", () => {
    const root = splitFixture();
    for (const [path, text] of Object.entries(snapshot(root))) {
      writeFixtureFile("", path, text.replaceAll("\n", "\r\n"));
    }
    const plan = planLocaleLayout(root, { domains });
    expect(checkLocaleLayout(root, plan)).toEqual([]);
    expect(writeLocaleLayout(root, plan)).toEqual([]);
  });
});

describe("i18n layout check", () => {
  test("reports a file over the size limit", async () => {
    const root = splitFixture();
    writeFixtureFile(root, `${I18N}/large-copy.ts`, `// ${"x".repeat(MAX_I18N_FILE_BYTES)}\n`);
    expect(checkLocaleLayout(root, planLocaleLayout(root, { domains }))).toEqual([
      expect.objectContaining({ kind: "oversized-file", file: `${I18N}/large-copy.ts` }),
    ]);
    const report = await runCheckI18n({ rootDir: root, domains });
    expect(report.catalogErrors).toContainEqual(expect.objectContaining({
      kind: "oversized-file", file: `${I18N}/large-copy.ts`, key: "-",
    }));
  });

  function addEnglishTable(root: string, key: string): void {
    writeFixtureFile(root, `${I18N}/extra-copy.ts`,
      `export const extraCopy = (locale: string): Record<string, string> => ({ "${key}": \`Text \${locale}\` });\n`);
    edit(root, `${I18N}/en.ts`, "import {", 'import { extraCopy } from "./extra-copy";\nimport {');
    edit(root, `${I18N}/en.ts`, "  ...firstPage,", '  ...extraCopy("en"),\n  ...firstPage,');
  }

  test("a copy table that only English has is added to the other locales", async () => {
    const root = splitFixture();
    addEnglishTable(root, "table.key");
    const report = await runCheckI18n({ rootDir: root, domains, fixLayout: true });
    expect(report.catalogErrors).toEqual([]);
    expect(read(root, `${I18N}/tr.ts`)).toContain('...extraCopy("tr")');
  });

  test("the checker attributes copy errors without calling unrelated exports", async () => {
    const root = splitFixture();
    addEnglishTable(root, "table.key");
    const file = `${I18N}/extra-copy.ts`;
    writeFixtureFile(root, file, [
      'export const extraCopy = (locale: string) => ({ "table.key": locale === "ko" ? "테스트" : locale + " {name}" });',
      'export let calls = 0;',
      'export function useCopy() { calls++; }',
      'export function helper() { calls++; }',
    ].join("\n"));
    const report = await runCheckI18n({ rootDir: root, domains, fixLayout: true });
    expect(report.catalogErrors).toContainEqual(expect.objectContaining({
      kind: "placeholder-mismatch", file, locale: "ko", key: "table.key",
    }));
    expect((await import(pathToFileURL(join(root, file)).href)).calls).toBe(0);
    expect(report.summary.sidecarFiles).toBe(1);
  });

  test("the checker reports the child of a composed table for invalid and missing translations", async () => {
    const root = splitFixture();
    addEnglishTable(root, "table.placeholder");
    const file = `${I18N}/child-copy.ts`;
    writeFixtureFile(root, file, [
      'export const childCopy = (locale: string) => ({',
      '  "table.placeholder": locale === "ko" ? "이름" : locale + " {name}",',
      '  ...(locale === "ko" ? {} : { "table.missing": "Hello " + locale }),',
      '  "table.empty": locale === "en" ? "" : "Title " + locale,',
      '});',
      'export let calls = 0;',
      'export function useChild() { calls++; }',
    ].join("\n"));
    writeFixtureFile(root, `${I18N}/extra-copy.ts`, [
      'import { childCopy as inner } from "./child-copy";',
      'export function extraCopy(locale: string) { return { ...inner(locale) }; }',
    ].join("\n"));
    const report = await runCheckI18n({ rootDir: root, domains, fixLayout: true });
    expect(report.catalogErrors).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "placeholder-mismatch", file, locale: "ko", key: "table.placeholder" }),
      expect.objectContaining({ kind: "missing-key", file, locale: "ko", key: "table.missing" }),
      expect.objectContaining({ kind: "empty-value", file, locale: "en", key: "table.empty" }),
    ]));
    expect((await import(pathToFileURL(join(root, file)).href)).calls).toBe(0);
  });

  test("child paths, local table prefixes and literal overrides keep their source in spread order", async () => {
    const root = splitFixture();
    addEnglishTable(root, "table.key");
    const wrapper = `${I18N}/extra-copy.ts`;
    const direct = `${I18N}/direct-copy.ts`;
    const child = `${I18N}/child-copy.ts`;
    writeFixtureFile(root, `${I18N}/helper.ts`,
      'export const helper = locale => ({ opaque: locale === "ko" ? "이름" : locale + " {name}" });');
    writeFixtureFile(root, child, [
      'export const earlierCopy = locale => ({ opaque: locale, subtitle: locale });',
      'export function childCopy(locale: string) {',
      '  const value = locale === "ko" ? "이름" : locale + " {name}";',
      '  return { "child.key": value, title: locale, subtitle: value };',
      '}',
    ].join("\n"));
    writeFixtureFile(root, `${I18N}/nested/part-copy.ts`, [
      'import { childCopy } from "../child-copy";',
      'export const partCopy = (locale: string) => { const part = childCopy(locale); return { ...part }; };',
    ].join("\n"));
    writeFixtureFile(root, direct, [
      'const copyTable = (prefix, rows) => locale => ({ [prefix + ".key"]: rows.key(locale) });',
      'const rows = { key: locale => locale === "ko" ? "이름" : locale + " {name}" };',
      'const baseCopy = copyTable("table", rows);',
      'export const directCopy = locale => ({ ...baseCopy(locale), "table.override": locale });',
    ].join("\n"));
    writeFixtureFile(root, wrapper, [
      'import { partCopy } from "./nested/part-copy";',
      'import { directCopy } from "./direct-copy";',
      'import { earlierCopy } from "./child-copy";',
      'import { helper } from "./helper";',
      'const mixed = locale => ({ ...earlierCopy(locale), ...helper(locale) });',
      'export const extraCopy = locale => {',
      '  const title = locale === "ko" ? "이름" : locale + " {name}", subtitle = locale;',
      '  return { ...earlierCopy(locale), ...mixed(locale), "table.key": locale, ...directCopy(locale),',
      '    subtitle, ...partCopy(locale), title, ...(locale === "ko" ? {} : {}),',
      '    "table.override": title };',
      '};',
    ].join("\n"));
    const report = await runCheckI18n({ rootDir: root, domains, fixLayout: true });
    const mismatches = report.catalogErrors.filter(error => error.kind === "placeholder-mismatch" && error.locale === "ko");
    expect(Object.fromEntries(mismatches.map(error => [error.key, error.file]))).toEqual({
      "child.key": child, "table.key": direct, "table.override": wrapper, title: wrapper, subtitle: child, opaque: wrapper,
    });
  });

  test("ownership follows returned values and ignores unused scopes", async () => {
    const root = splitFixture();
    addEnglishTable(root, "unused");
    const wrapper = `${I18N}/extra-copy.ts`;
    const child = `${I18N}/entry-copy.ts`;
    writeFixtureFile(root, child, [
      'const copyTable = (prefix, rows) => locale => ({ [prefix + ".inline"]: rows.inline(locale) });',
      'const single = copyTable("table", { inline: locale => locale === "ko" ? "이름" : locale + " {name}" });',
      'export const entryCopy = locale => ({ ...single(locale),',
      '  "table.local": locale === "ko" ? "이름" : locale + " {name}" });',
      'export const direct = locale => ({ "table.computed": locale, "table.nested": locale === "ko" ? "이름" : locale + " {name}" });',
    ].join("\n"));
    writeFixtureFile(root, wrapper, [
      'import { entryCopy, direct } from "./entry-copy";',
      'export function extraCopy(locale) {',
      '  const part = { ...entryCopy(locale) };',
      '  return { ...part, ...direct(locale), ["table.computed"]: locale === "ko" ? "이름" : locale + " {name}" };',
      '  function unused() { return { "table.nested": "not a translation" }; }',
      '}',
    ].join("\n"));
    const report = await runCheckI18n({ rootDir: root, domains, fixLayout: true });
    const mismatches = report.catalogErrors.filter(error => error.kind === "placeholder-mismatch" && error.locale === "ko");
    expect(Object.fromEntries(mismatches.map(error => [error.key, error.file]))).toEqual({
      "table.local": child, "table.nested": child, "table.computed": wrapper, "table.inline": child,
    });
  });

  test("a returned function keeps its lexical bindings, including hoisted helpers", async () => {
    const root = splitFixture();
    addEnglishTable(root, "unused");
    const wrapper = `${I18N}/extra-copy.ts`;
    const child = `${I18N}/child-copy.ts`;
    writeFixtureFile(root, child, [
      'const text = locale => locale === "ko" ? "이름" : locale + " {name}";',
      'export const childCopy = locale => ({ "table.scope": text(locale) });',
      'export const tailCopy = locale => ({ "table.hoist": text(locale) });',
    ].join("\n"));
    writeFixtureFile(root, wrapper, [
      'import { childCopy, tailCopy } from "./child-copy";',
      'function selected(locale) { return childCopy(locale); }',
      'export function extraCopy(locale) {',
      '  const childCopy = () => ({ "table.scope": "unrelated" });',
      '  return { ...selected(locale), ...later() };',
      '  function later() { return tailCopy(locale); }',
      '}',
    ].join("\n"));
    const report = await runCheckI18n({ rootDir: root, domains, fixLayout: true });
    const mismatches = report.catalogErrors.filter(error => error.kind === "placeholder-mismatch" && error.locale === "ko");
    expect(Object.fromEntries(mismatches.map(error => [error.key, error.file]))).toEqual({
      "table.scope": child, "table.hoist": child,
    });
  });

  test("branch returns agree on their child or fall back to the wrapper", async () => {
    const root = splitFixture();
    addEnglishTable(root, "unused");
    const wrapper = `${I18N}/extra-copy.ts`;
    const child = `${I18N}/child-copy.ts`;
    writeFixtureFile(root, child, [
      'const text = locale => locale === "ko" ? "이름" : locale + " {name}";',
      'export const childCopy = locale => ({ "table.same": text(locale) });',
      'export const altCopy = locale => ({ "table.either": text(locale) });',
    ].join("\n"));
    writeFixtureFile(root, wrapper, [
      'import { childCopy, altCopy } from "./child-copy";',
      'function selected(locale) {',
      '  if (locale === "ko") { const part = childCopy(locale); return part; }',
      '  else { return { ...childCopy(locale) }; }',
      '  return { "table.same": "unreachable" };',
      '}',
      'function different(locale) {',
      '  if (locale === "ko") return altCopy(locale);',
      '  return { "table.either": locale + " {name}" };',
      '}',
      'export const extraCopy = locale => ({ ...selected(locale), ...different(locale) });',
    ].join("\n"));
    const report = await runCheckI18n({ rootDir: root, domains, fixLayout: true });
    const mismatches = report.catalogErrors.filter(error => error.kind === "placeholder-mismatch" && error.locale === "ko");
    expect(Object.fromEntries(mismatches.map(error => [error.key, error.file]))).toEqual({
      "table.same": child, "table.either": wrapper,
    });
  });

  test("repeated spreads reuse shapes without retaining a caller prefix or position", () => {
    const root = fixture();
    const child = `${I18N}/child-copy.ts`;
    writeFixtureFile(root, child, 'export const childCopy = () => ({ "key": "child" });');
    const wrapper = `${I18N}/extra-copy.ts`;
    const depth = 12;
    writeFixtureFile(root, wrapper, [
      'import { childCopy } from "./child-copy";',
      'const base = (again = false) => again ? base() : childCopy();',
      'const part0 = base();',
      ...Array.from({ length: depth }, (_, i) => "const part" + (i + 1) + " = { ...part" + i + ", ...part" + i + " };"),
      'const copyTable = (prefix, rows) => () => ({ [prefix + ".key"]: rows.key });',
      `const lhs = copyTable("left", part${depth}), rhs = copyTable("right", part${depth});`,
      'export const extraCopy = () => ({ ...lhs(), "left.key": "override", ...rhs(), ...lhs() });',
    ].join("\n"));
    let visits = 0;
    const ts = loadTypeScript(root);
    const sources = copySourceLookup(root, {
      ...ts,
      isObjectLiteralExpression(node): node is TsObjectLiteralExpression {
        const match = ts.isObjectLiteralExpression(node);
        if (match) visits++;
        return match;
      },
    });
    expect(Object.fromEntries(sources(join(root, wrapper), "extraCopy"))).toEqual({
      "left.key": child, "right.key": child,
    });
    expect(sources(join(root, wrapper), "extraCopy").get("left.key")).toBe(child);
    expect(visits).toBeGreaterThan(0);
    expect(visits).toBeLessThanOrEqual(depth + 2);
  });

  test("recursive table lookups cannot poison a later spread or another export", () => {
    const root = fixture();
    const child = `${I18N}/child-copy.ts`;
    const wrapper = `${I18N}/extra-copy.ts`;
    writeFixtureFile(root, child, 'export const childCopy = () => ({ key: "child" });');
    writeFixtureFile(root, wrapper, [
      'import { childCopy } from "./child-copy";',
      'const first = (recurse = false) => recurse ? second() : childCopy();',
      'export const second = () => first();',
      'export const extraCopy = () => ({ ...first(), key: "local", ...second() });',
    ].join("\n"));
    for (const order of [["extraCopy", "second"], ["second", "extraCopy"]]) {
      const sources = copySourceLookup(root);
      for (const name of order) expect(sources(join(root, wrapper), name).get("key")).toBe(child);
    }
  });

  test("only the declared binding supplies keys across redeclarations and destructuring", () => {
    const root = fixture();
    const child = `${I18N}/child-copy.ts`;
    const wrapper = `${I18N}/extra-copy.ts`;
    writeFixtureFile(root, child, 'export const childCopy = () => ({ key: "child" });');
    writeFixtureFile(root, wrapper, [
      'import { childCopy } from "./child-copy";',
      'var part = childCopy; var part;',
      'export function repeated() { return part(); }',
      'let stable = childCopy;',
      'export function readStable() { return stable(); }',
      'function shadow() { let stable = childCopy; stable = () => ({ key: "other" }); }',
      'let selected = childCopy;',
      'selected = () => ({ key: "local" });',
      'export const reassigned = () => selected();',
      'let nestedWrite = childCopy;',
      '({ nestedWrite } = { nestedWrite: selected });',
      'export const changed = () => nestedWrite();',
      'const key = ["ke", "y"].join("");',
      'export const computed = () => ({ ...childCopy(), [key]: "local" });',
      'export const earlier = () => ({ [key]: "local", ...childCopy() });',
      'export const known = () => ({ ...childCopy(), ["different"]: "local" });',
      'export function mutated() { const rows = { ...childCopy() }; rows["key"] = "local"; return rows; }',
      'export function aliased() { const rows = childCopy(); const alias = rows; alias.key = "local"; return rows; }',
      'export function assigned() { const rows = childCopy(); let alias; alias = rows; Object.assign(alias, { key: "local" }); return rows; }',
      'export function cloned() { const rows = childCopy(); const copy = { ...rows }; copy.key = "local"; return rows; }',
      'export function local() { var part; return { ...part }; }',
      'function nested({ a: [childCopy] }) { return childCopy(); }',
      'export const param = () => nested({ a: [() => ({ key: "local" })] });',
      'export function destructured() {',
      '  const { childCopy } = { childCopy: () => ({ key: "local" }) };',
      '  return childCopy();',
      '}',
    ].join("\n"));
    const sources = copySourceLookup(root);
    for (const name of ["repeated", "readStable", "earlier", "known", "cloned"]) {
      expect(sources(join(root, wrapper), name).get("key")).toBe(child);
    }
    for (const name of ["local", "param", "destructured", "reassigned", "changed", "computed", "mutated", "aliased", "assigned"]) {
      expect(sources(join(root, wrapper), name).get("key") ?? wrapper).toBe(wrapper);
    }
  });

  test("returns respect switch scopes, loops and overriding finally blocks", () => {
    const root = fixture();
    const child = `${I18N}/child-copy.ts`;
    const wrapper = `${I18N}/extra-copy.ts`;
    writeFixtureFile(root, child, 'export const childCopy = () => ({ key: "child" });');
    writeFixtureFile(root, wrapper, [
      'import { childCopy } from "./child-copy";',
      'export function table(locale) {',
      '  switch (locale) { case "ko": return childCopy(); default: return { ...childCopy() }; }',
      '  return { key: "unreachable" };',
      '}',
      'export function other(locale) {',
      '  switch (locale) { default: const childCopy = () => ({ key: "local" }); return childCopy(); }',
      '}',
      'export function loop() {',
      '  for (const value of [1]) { class Unused { method() { return { key: "unused" }; } } return childCopy(); }',
      '}',
      'export function attempt() { try { return childCopy(); } catch { throw new Error(); } }',
      'export function final() { try { return { key: "unused" }; } finally { return childCopy(); } }',
      'export function shadow() { try { return childCopy(); } finally { return { key: "local" }; } }',
    ].join("\n"));
    const sources = copySourceLookup(root);
    for (const name of ["table", "loop", "attempt", "final"]) {
      expect(sources(join(root, wrapper), name).get("key")).toBe(child);
    }
    for (const name of ["other", "shadow"]) {
      expect(sources(join(root, wrapper), name).get("key") ?? wrapper).toBe(wrapper);
    }
  });

  test("a key that a copy table and a domain module both define stops the fix", async () => {
    const root = splitFixture();
    addEnglishTable(root, "action.save");
    const before = snapshot(root);
    const report = await runCheckI18n({ rootDir: root, domains, fixLayout: true });
    expect(report.catalogErrors).toContainEqual(expect.objectContaining({ kind: "duplicate-key", key: "action.save" }));
    expect(report.layoutFixed).toEqual([]);
    expect(snapshot(root)).toEqual(before);
  });

  test("a prefix in two domains is an error, and the longest prefix wins", () => {
    expect(() => domainByPrefix({ one: ["a"], two: ["a"] })).toThrow('"a" is listed under both "one" and "two"');
    const owners = domainByPrefix({ one: ["a"], two: ["a.b"] });
    expect(domainOfKey("a.c", owners)).toBe("one");
    expect(domainOfKey("a.b.c", owners)).toBe("two");
    expect(domainOfKey("a.bc", owners)).toBe("one");
    expect(domainOfKey("ab", owners)).toBeNull();
  });

  test("this repository follows its own layout in every locale", () => {
    const plan = planLocaleLayout(repoPath());
    expect(checkLocaleLayout(repoPath(), plan)).toEqual([]);
    const englishKeys = [...plan.keys.get("en")!.keys()].sort();
    for (const locale of GUI_LOCALES) {
      expect([...plan.keyFiles.get(locale)!.keys()].sort(), locale).toEqual(englishKeys);
    }
    const used = new Set([...plan.keyFiles.get("en")!.values()].map(path => path.split("/").at(-1)!.slice(0, -3)));
    expect([...used].sort()).toEqual(Object.keys(LOCALE_DOMAINS).sort());
  });
});

describe("--compare-ref", () => {
  function committedFixture(prepare: (root: string) => void = () => {}): string {
    const root = fixture();
    prepare(root);
    const git = fixtureGit(root);
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "catalogs");
    return root;
  }

  test("splitting the catalogs is no difference, and the index and tree stay as they were", async () => {
    const root = committedFixture();
    writeLocaleLayout(root, planLocaleLayout(root, { domains }));
    const status = fixtureGit(root)("status", "--porcelain");
    const result = await compareWithRef(root, "HEAD");
    expect(result.differences).toBe(0);
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(result.comparisons.filter(row => row.table === "catalog").map(row => [row.table, row.locale, row.keys]))
      .toEqual(GUI_LOCALES.map(locale => ["catalog", locale, Object.keys(FIXTURE_ENGLISH).length]));
    expect(fixtureGit(root)("status", "--porcelain")).toBe(status);
  });

  test("names each added, removed and changed key, also on a second run in one process", async () => {
    const root = committedFixture();
    expect((await compareWithRef(root, "HEAD")).differences).toBe(0);

    writeSingleFileLocale(root, "pt", { "greeting.hello": "Olá  {name}", "other.new": "Novo" });
    const result = await compareWithRef(root, "HEAD");
    expect(result.differences).toBe(3);
    expect(result.comparisons.filter(row => row.added.length + row.removed.length + row.changed.length > 0)).toEqual([{
      table: "catalog", locale: "pt", keys: 2, added: ["other.new"], removed: ["action.save"],
      changed: [{ key: "greeting.hello", before: "Olá {name}", after: "Olá  {name}" }],
    }]);
    const report = await runCheckI18n({ rootDir: root, domains, compareRef: "HEAD" });
    expect(report.ok).toBe(false);
    expect(report.comparison?.differences).toBe(3);
  });

  test("a lab override does not hide a changed key under it", async () => {
    const overrides = Object.fromEntries(GUI_LOCALES.map(locale => [locale, { "action.save": `Lab ${locale}` }]));
    const root = committedFixture(target => writeFixtureFile(
      target, `${I18N}/lab-translations.ts`, `export const LAB_CATALOG_OVERRIDES = ${JSON.stringify(overrides)};\n`));
    writeSingleFileLocale(root, "vi", { ...FIXTURE_TRANSLATIONS.vi, "action.save": "Lưu" });
    const result = await compareWithRef(root, "HEAD");
    expect(result.differences).toBe(1);
    expect(result.comparisons.map(row => row.table)).toContain("lab overrides");
  });

  test("a change that only the registry or the loader makes is a difference", async () => {
    const imports = GUI_LOCALES.map(locale => `import { ${localeExportName(locale)} } from "./${locale}";\n`).join("");
    const names = GUI_LOCALES.map(locale => `"${locale}": ${localeExportName(locale)}`).join(", ");
    const registry = `${imports}export const DICTS: Record<string, Record<string, string>> = { ${names} };\n`;
    const loader = 'import { DICTS } from "./catalogs";\nexport const loadLocaleCatalog = async (locale: string) => DICTS[locale];\n';
    const root = committedFixture(target => {
      writeFixtureFile(target, `${I18N}/catalogs.ts`, registry);
      writeFixtureFile(target, `${I18N}/loader.ts`, loader);
    });
    expect((await compareWithRef(root, "HEAD")).differences).toBe(0);

    const tablesWithDifferences = async () => (await compareWithRef(root, "HEAD")).comparisons
      .filter(row => row.changed.length > 0).map(row => `${row.table} ${row.locale}`);
    writeFixtureFile(root, `${I18N}/loader.ts`, loader.replace("DICTS[locale]", '({ ...DICTS[locale], "action.save": "?" })'));
    expect(await tablesWithDifferences()).toEqual(GUI_LOCALES.map(locale => `loader ${locale}`));
    writeFixtureFile(root, `${I18N}/loader.ts`, loader);
    writeFixtureFile(root, `${I18N}/catalogs.ts`, registry.replace('"ko": ko', '"ko": { ...ko, "action.save": "?" }'));
    expect(await tablesWithDifferences()).toEqual(["loader ko", "registry ko"]);
  });

  test("a table that disappeared counts as removed keys", async () => {
    const labels = Object.fromEntries(GUI_LOCALES.map(locale => [locale, { model: `Model ${locale}` }]));
    const path = `${I18N}/routing-compatibility-labels.ts`;
    const root = committedFixture(target => writeFixtureFile(
      target, path, `export const ROUTING_COMPATIBILITY_FIELD_LABELS = ${JSON.stringify(labels)};\n`));
    rmSync(join(root, path));
    const rows = (await compareWithRef(root, "HEAD")).comparisons.filter(row => row.table === "routing labels");
    expect(rows.map(row => row.removed)).toEqual(GUI_LOCALES.map(() => ["model"]));
  });

  test("text that a component reads without a catalog is compared by module", async () => {
    const table = (text: string) => `export const table = (locale: string) => ({ shared: ` + "`${locale} " + text + "` });\n";
    const root = committedFixture(target => {
      writeFixtureFile(target, `${I18N}/one-copy.ts`, table("one"));
      writeFixtureFile(target, `${I18N}/two-copy.ts`, table("two"));
      writeFixtureFile(target, `${I18N}/state-labels.ts`, 'export const label = (state: string) => (state === "on" ? "On" : "Off");\n');
    });
    expect((await compareWithRef(root, "HEAD")).differences).toBe(0);
    // Two tables that swap the texts of a key they share, and a text that only a function returns.
    writeFixtureFile(root, `${I18N}/one-copy.ts`, table("two"));
    writeFixtureFile(root, `${I18N}/two-copy.ts`, table("one"));
    edit(root, `${I18N}/state-labels.ts`, '"On"', '"Active"');
    const changed = (await compareWithRef(root, "HEAD")).comparisons.filter(row => row.changed.length > 0);
    expect(changed.map(row => [row.table, row.locale, row.changed.map(({ key }) => key)]))
      .toEqual([["standalone modules", "all", ["one-copy.ts", "state-labels.ts", "two-copy.ts"]]]);
  });

  test("a copy table of the catalogs may be split, unless it also exports something else", async () => {
    const table = (name: string, keys: string[]) =>
      `export const ${name} = (locale: string): Record<string, string> => ({ ${keys.map(key => `"${key}": "${key} " + locale`).join(", ")} });\n`;
    const spread = (root: string, name: string, file: string) => {
      for (const locale of GUI_LOCALES) {
        const entry = read(root, `${I18N}/${locale}.ts`);
        writeFixtureFile(root, `${I18N}/${locale}.ts`, `import { ${name} } from "./${file}";\n` +
          entry.replace(" = {\n", () => ` = {\n  ...${name}("${locale}"),\n`));
      }
    };
    const root = committedFixture(target => {
      writeFixtureFile(target, `${I18N}/big-copy.ts`, table("bigCopy", ["t.a", "t.b"]));
      spread(target, "bigCopy", "big-copy");
    });
    writeFixtureFile(root, `${I18N}/big-copy.ts`, table("bigCopy", ["t.a"]));
    writeFixtureFile(root, `${I18N}/rest-copy.ts`, table("restCopy", ["t.b"]));
    spread(root, "restCopy", "rest-copy");
    expect((await compareWithRef(root, "HEAD")).differences).toBe(0);

    writeFixtureFile(root, `${I18N}/rest-copy.ts`, `${table("restCopy", ["t.b"])}export const format = (text: string) => "> " + text;\n`);
    const result = await compareWithRef(root, "HEAD");
    expect(result.comparisons.at(-1)!.added).toEqual(["rest-copy.ts"]);
    expect(result.differences).toBe(1);
  });

  test("an unknown ref or an incomplete side is an error, never zero differences", async () => {
    const root = committedFixture();
    await expect(compareWithRef(root, "no-such-ref")).rejects.toThrow("no-such-ref");
    await expect(compareWithRef(root, "--help")).rejects.toThrow();
    writeFixtureFile(root, `${I18N}/ru.ts`, `export const ${localeExportName("ru")} = {};\n`);
    await expect(compareWithRef(root, "HEAD")).rejects.toThrow('working tree: catalog "ru" is empty');
  });
});

describe("check:i18n arguments", () => {
  test("reads values in both forms and rejects what it does not know", () => {
    expect(parseArgs(["--fix-layout", "--compare-ref", "origin/dev"])).toEqual({ fixLayout: true, compareRef: "origin/dev" });
    expect(parseArgs(["--compare-ref=HEAD~1", "--json"])).toEqual({ compareRef: "HEAD~1", json: true });
    for (const argv of [["--compare-ref"], ["--compare-ref="], ["--compare-ref", "--json"], ["--compare-refs", "HEAD"], ["--json=1"], ["HEAD"]]) {
      expect(() => parseArgs(argv), argv.join(" ")).toThrow();
    }
  });
});
