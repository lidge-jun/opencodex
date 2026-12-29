import { expect, test } from "bun:test";
import { DICTS } from "../src/i18n/catalogs";

const LOCALES = ["en", "de", "fr", "ja", "ko", "ru", "zh", "zh-TW"] as const;

async function read(path: string): Promise<string> {
  return Bun.file(new URL(path, import.meta.url)).text();
}

test("Grok is an available source choice", async () => {
  const source = await read("../src/components/v2-usage/usage-source.ts");
  expect(source).toContain('"grok"');
});

test("every locale carries the grok surface label", () => {
  const missing: string[] = [];
  for (const locale of LOCALES) {
    if (!DICTS[locale]["logs.filter.surface.grok"]) missing.push(locale);
  }
  expect(missing).toEqual([]);
});
