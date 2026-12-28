import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { LocaleDomainTable } from "../../scripts/lib/i18n-domains";
import { GUI_LOCALES, localeExportName, type GuiLocale } from "../../scripts/lib/i18n-layout";

/** The domain table of every i18n fixture: two domains, and a longer prefix that leaves the first. */
export const FIXTURE_DOMAINS: LocaleDomainTable = {
  "first-page": ["action", "greeting"],
  "second-page": ["greeting.formal", "other"],
};

export const FIXTURE_ENGLISH: Readonly<Record<string, string>> = {
  "greeting.hello": "Hello {name}",
  "action.save": "Save changes",
};

export const FIXTURE_TRANSLATIONS: Record<Exclude<GuiLocale, "en">, Record<string, string>> = {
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

export function writeFixtureFile(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, "utf8");
}

/** Write one locale the way the old single-file catalogs were: all strings in `<locale>.ts`. */
export function writeSingleFileLocale(root: string, locale: GuiLocale, entries: Record<string, string>): void {
  const body = Object.entries(entries).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},\n`).join("");
  writeFixtureFile(
    root,
    `gui/src/i18n/${locale}.ts`,
    `export const ${localeExportName(locale)} = {\n${body}}${locale === "en" ? " as const" : ""};\n`,
  );
}

/** A temporary checkout with all 12 locales in single files. The caller removes it. */
export function createI18nFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "ocx-check-i18n-"));
  for (const locale of GUI_LOCALES) {
    writeSingleFileLocale(root, locale, locale === "en" ? FIXTURE_ENGLISH : FIXTURE_TRANSLATIONS[locale]);
  }
  return root;
}
