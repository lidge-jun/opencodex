import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { detectInitial, LOCALES } from "../../gui/src/i18n/shared";

// The inline <head> script in gui/index.html sets <html lang> before first paint so the :lang()
// font stacks in styles.css apply without a flash. It must agree with detectInitial() across all
// 12 supported locales.
const BOOT_SCRIPTS = [
  ["gui/index.html", readFileSync(join(import.meta.dir, "../../gui/index.html"), "utf8")],
].map(([name, html]) => [name, html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? ""] as const);

const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

afterEach(() => {
  if (originalLocalStorage) Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
  if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
});

function storageWith(lang: string | null, blocked = false) {
  const removed: string[] = [];
  return {
    getItem: (key: string) => {
      if (blocked) throw new Error("SecurityError");
      return key === "ocx-lang" ? lang : null;
    },
    removeItem: (key: string) => removed.push(key),
    removed,
  };
}

function bootLang(script: string, storage: ReturnType<typeof storageWith>, language: string): string {
  const documentElement = { lang: "en", setAttribute() {}, removeAttribute() {} };
  const location = { hash: "", search: "", replace() {} };
  runInNewContext(script, { localStorage: storage, navigator: { language }, document: { documentElement }, location });
  return documentElement.lang;
}

function expectedLang(storage: ReturnType<typeof storageWith>, language: string): string {
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: { language }, configurable: true, writable: true });
  const locale = detectInitial();
  return LOCALES.find((entry) => entry.code === locale)!.htmlLang;
}

const cases: [string | null, boolean, string][] = [
  [null, false, "en-US"],
  [null, false, "zh-CN"],
  [null, false, "zh-HK"],
  [null, false, "zh-Hant-TW"],
  [null, false, "ja-JP"],
  [null, false, "ko-KR"],
  [null, false, "de-DE"],
  [null, false, "fr-FR"],
  [null, false, "ru-RU"],
  [null, false, "tr-TR"],
  [null, false, "vi-VN"],
  [null, false, "pt-BR"],
  [null, false, "es-MX"],
  [null, false, "es-419"],
  ["zh", false, "en-US"],
  ["zh-TW", false, "en-US"],
  ["es", false, "en-US"],
  ["ko", false, "ja-JP"],
  ["bogus", false, "ja-JP"],
  ["zh", true, "zh-TW"],
];

test("index.html boot script sets <html lang> exactly like detectInitial()", () => {
  for (const [name, script] of BOOT_SCRIPTS) {
    expect(script, name).toContain("ocx-lang");
    for (const [stored, blocked, language] of cases) {
      const storage = storageWith(stored, blocked);
      expect(`${name}:${stored}/${blocked}/${language} -> ${bootLang(script, storage, language)}`).toBe(
        `${name}:${stored}/${blocked}/${language} -> ${expectedLang(storage, language)}`,
      );
    }
  }
});

test("index.html clears the retired classic dashboard preference without redirecting", () => {
  const script = BOOT_SCRIPTS[0]![1];
  const removed: string[] = [];
  const replacements: string[] = [];
  const storage = {
    getItem: (key: string) => key === "ocx-ui" ? "classic" : null,
    removeItem: (key: string) => removed.push(key),
  };
  runInNewContext(script, {
    localStorage: storage,
    navigator: { language: "en-US" },
    document: { documentElement: { setAttribute() {}, removeAttribute() {} } },
    location: { hash: "", search: "", replace: (value: string) => replacements.push(value) },
  });
  expect(removed).toEqual(["ocx-ui"]);
  expect(replacements).toEqual([]);
});
