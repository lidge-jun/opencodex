import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runCheckI18n as runCheck, type CheckI18nOptions } from "../../scripts/check-i18n";
import { GUI_LOCALES, type GuiLocale } from "../../scripts/lib/i18n-layout";
import { planLocaleLayout, writeLocaleLayout } from "../../scripts/lib/i18n-locale-files";
import {
  createI18nFixture,
  FIXTURE_DOMAINS,
  FIXTURE_ENGLISH,
  FIXTURE_TRANSLATIONS,
  writeFixtureFile,
  writeSingleFileLocale,
} from "../helpers/i18n-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const runCheckI18n = (options: CheckI18nOptions) => runCheck({ domains: FIXTURE_DOMAINS, ...options });

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await removeTreeWithRetry(tempDirs.pop()!);
  }
});

interface FixtureOptions {
  enEntries?: Record<string, string>;
  localeOverrides?: Partial<Record<Exclude<GuiLocale, "en">, Record<string, string | undefined>>>;
  componentTsx?: string;
  baseline?: Record<string, number>;
}

function createFixture(options: FixtureOptions = {}): string {
  const root = createI18nFixture();
  tempDirs.push(root);

  writeSingleFileLocale(root, "en", options.enEntries ?? FIXTURE_ENGLISH);
  for (const locale of GUI_LOCALES) {
    if (locale === "en") continue;
    const base: Record<string, string> = { ...FIXTURE_TRANSLATIONS[locale] };
    for (const [key, value] of Object.entries(options.localeOverrides?.[locale] ?? {})) {
      if (value === undefined) delete base[key];
      else base[key] = value;
    }
    writeSingleFileLocale(root, locale, base);
  }
  const plan = planLocaleLayout(root, { domains: FIXTURE_DOMAINS });
  expect(plan.blocking).toEqual([]);
  writeLocaleLayout(root, plan);

  writeFixtureFile(
    root,
    "gui/src/components/Sample.tsx",
    options.componentTsx ??
      `export function Sample({ t }: { t: (k: string) => string }) {\n  return <button title={t("action.save")}>{t("greeting.hello")}</button>;\n}\n`,
  );
  writeFixtureFile(
    root,
    "tests/fixtures/i18n-hardcoded-baseline.json",
    `${JSON.stringify({ version: 1, files: options.baseline ?? {} }, null, 2)}\n`,
  );
  return root;
}

describe("check:i18n unified gate", () => {
  test("passes cleanly on a fully translated fixture with zero hardcoded UI text", async () => {
    const root = createFixture();
    const report = await runCheckI18n({ rootDir: root });
    expect(report.ok).toBe(true);
    expect(report.catalogErrors).toEqual([]);
    expect(report.untranslated).toEqual([]);
    expect(report.referenceErrors).toEqual([]);
    expect(report.hardcodedRegressions).toEqual([]);
  });

  test("red -> green: detects a missing key in a non-English locale", async () => {
    const redRoot = createFixture({
      localeOverrides: { ja: { "action.save": undefined } },
    });
    const red = await runCheckI18n({ rootDir: redRoot });
    expect(red.ok).toBe(false);
    expect(red.catalogErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "missing-key", locale: "ja", key: "action.save" }),
      ]),
    );

    const greenRoot = createFixture();
    const green = await runCheckI18n({ rootDir: greenRoot });
    expect(green.ok).toBe(true);
  });

  test("red -> green: detects untranslated English prose in any non-English locale", async () => {
    const redRoot = createFixture({
      localeOverrides: { de: { "action.save": "Save changes" } },
    });
    const red = await runCheckI18n({ rootDir: redRoot });
    expect(red.ok).toBe(false);
    expect(red.untranslated).toEqual([
      expect.objectContaining({
        locale: "de",
        file: "gui/src/i18n/locales/de/first-page.ts",
        key: "action.save",
        enValue: "Save changes",
        currentValue: "Save changes",
      }),
    ]);

    const greenRoot = createFixture();
    const green = await runCheckI18n({ rootDir: greenRoot });
    expect(green.ok).toBe(true);
  });

  test("red -> green: detects placeholder mismatches ({foo} / {{foo}} / %s)", async () => {
    const redRoot = createFixture({
      localeOverrides: { ko: { "greeting.hello": "안녕하세요 {user}" } },
    });
    const red = await runCheckI18n({ rootDir: redRoot });
    expect(red.ok).toBe(false);
    expect(red.catalogErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "placeholder-mismatch",
          locale: "ko",
          key: "greeting.hello",
        }),
      ]),
    );

    const greenRoot = createFixture();
    const green = await runCheckI18n({ rootDir: greenRoot });
    expect(green.ok).toBe(true);
  });

  test("red -> green: detects new hardcoded UI text exceeding baseline and shrinks baseline cleanly", async () => {
    const redRoot = createFixture({
      componentTsx: `export function Sample() {\n  return <div title="Unsaved changes">Click to continue</div>;\n}\n`,
      baseline: { "gui/src/components/Sample.tsx": 1 },
    });
    const red = await runCheckI18n({ rootDir: redRoot });
    expect(red.ok).toBe(false);
    expect(red.hardcodedRegressions).toHaveLength(1);
    expect(red.hardcodedRegressions[0]).toMatchObject({
      file: "gui/src/components/Sample.tsx",
      baseline: 1,
      actual: 2,
    });

    const shrunkRoot = createFixture({
      baseline: { "gui/src/components/Sample.tsx": 2 },
    });
    const shrunk = await runCheckI18n({ rootDir: shrunkRoot, shrinkHardcodedBaseline: true });
    expect(shrunk.ok).toBe(true);
    const saved = await Bun.file(join(shrunkRoot, "tests/fixtures/i18n-hardcoded-baseline.json")).json();
    expect(saved.files).toEqual({});
  });

  test("detects invalid static t() references", async () => {
    const root = createFixture({
      componentTsx: `export function Sample({ t }: { t: (k: string) => string }) {\n  return <span>{t("nonexistent.key")}</span>;\n}\n`,
    });
    const report = await runCheckI18n({ rootDir: root });
    expect(report.ok).toBe(false);
    expect(report.referenceErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "invalid-t-reference", key: "nonexistent.key" }),
      ]),
    );
  });
});
