import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCheckI18n } from "../../scripts/check-i18n";
import { GUI_LOCALES, type GuiLocale } from "../../scripts/lib/i18n-layout";
import { removeTreeWithRetry } from "../helpers/remove-tree";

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

const DEFAULT_TRANSLATIONS: Record<Exclude<GuiLocale, "en">, Record<string, string>> = {
  de: { "greeting.hello": "Hallo {name}", "action.save": "Änderungen speichern" },
  fr: { "greeting.hello": "Bonjour {name}", "action.save": "Enregistrer les modifications" },
  ko: { "greeting.hello": "안녕하세요 {name}", "action.save": "변경 사항 저장" },
  zh: { "greeting.hello": "你好 {name}", "action.save": "保存更改" },
  "zh-TW": { "greeting.hello": "你好 {name}", "action.save": "儲存變更" },
  ru: { "greeting.hello": "Привет {name}", "action.save": "Сохранить изменения" },
  ja: { "greeting.hello": "こんにちは {name}", "action.save": "変更を保存" },
  tr: { "greeting.hello": "Merhaba {name}", "action.save": "Değişiklikleri kaydet" },
  vi: { "greeting.hello": "Xin chào {name}", "action.save": "Lưu thay đổi" },
  pt: { "greeting.hello": "Olá {name}", "action.save": "Salvar alterações" },
  es: { "greeting.hello": "Hola {name}", "action.save": "Guardar cambios" },
};

function createFixture(options: FixtureOptions = {}): string {
  const root = mkdtempSync(join(tmpdir(), "ocx-check-i18n-"));
  tempDirs.push(root);

  const i18nDir = join(root, "gui/src/i18n");
  const compDir = join(root, "gui/src/components");
  const fixturesDir = join(root, "tests/fixtures");
  mkdirSync(i18nDir, { recursive: true });
  mkdirSync(compDir, { recursive: true });
  mkdirSync(fixturesDir, { recursive: true });

  const enEntries = options.enEntries ?? {
    "greeting.hello": "Hello {name}",
    "action.save": "Save changes",
  };
  writeFileSync(
    join(i18nDir, "en.ts"),
    `export const en = ${JSON.stringify(enEntries, null, 2)} as const;\n`,
    "utf8",
  );

  for (const locale of GUI_LOCALES) {
    if (locale === "en") continue;
    const exportName = locale === "zh-TW" ? "zhTW" : locale;
    const base: Record<string, string> = { ...DEFAULT_TRANSLATIONS[locale] };
    const overrides = options.localeOverrides?.[locale];
    if (overrides) {
      for (const [k, v] of Object.entries(overrides)) {
        if (v === undefined) delete base[k];
        else base[k] = v;
      }
    }
    writeFileSync(
      join(i18nDir, `${locale}.ts`),
      `export const ${exportName} = ${JSON.stringify(base, null, 2)};\n`,
      "utf8",
    );
  }

  writeFileSync(
    join(compDir, "Sample.tsx"),
    options.componentTsx ??
      `export function Sample({ t }: { t: (k: string) => string }) {\n  return <button title={t("action.save")}>{t("greeting.hello")}</button>;\n}\n`,
    "utf8",
  );

  writeFileSync(
    join(fixturesDir, "i18n-hardcoded-baseline.json"),
    `${JSON.stringify({ version: 1, files: options.baseline ?? {} }, null, 2)}\n`,
    "utf8",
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
        file: "gui/src/i18n/de.ts",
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

  test("preserves classic baseline entries when shrinking without --include-classic and scans classic when enabled", async () => {
    const root = createFixture({
      baseline: {
        "gui/classic/src/ClassicSample.tsx": 1,
        "gui/src/components/Sample.tsx": 2,
      },
    });
    const classicDir = join(root, "gui/classic/src");
    mkdirSync(classicDir, { recursive: true });
    writeFileSync(
      join(classicDir, "ClassicSample.tsx"),
      `export function ClassicSample() {\n  return <span>Hardcoded classic text</span>;\n}\n`,
      "utf8",
    );

    const shrunk = await runCheckI18n({ rootDir: root, shrinkHardcodedBaseline: true });
    expect(shrunk.ok).toBe(true);
    expect(shrunk.summary.hardcodedShrankFiles).toBe(0);
    const saved = await Bun.file(join(root, "tests/fixtures/i18n-hardcoded-baseline.json")).json();
    expect(saved.files).toEqual({ "gui/classic/src/ClassicSample.tsx": 1 });

    const withClassicOk = await runCheckI18n({ rootDir: root, includeClassic: true });
    expect(withClassicOk.ok).toBe(true);

    writeFileSync(
      join(classicDir, "ClassicSample.tsx"),
      `export function ClassicSample() {\n  return <span title="Another string">Hardcoded classic text</span>;\n}\n`,
      "utf8",
    );
    const withClassicRed = await runCheckI18n({ rootDir: root, includeClassic: true });
    expect(withClassicRed.ok).toBe(false);
    expect(withClassicRed.hardcodedRegressions[0]).toMatchObject({
      file: "gui/classic/src/ClassicSample.tsx",
      baseline: 1,
      actual: 2,
    });
  });
});
