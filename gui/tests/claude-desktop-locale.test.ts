import { expect, test } from "bun:test";
import { DICTS, LOCALES as REGISTERED_LOCALES } from "../src/i18n/shared";

const LOCALES = REGISTERED_LOCALES.map(locale => locale.code);

// `de.ts` is typed `Record<TKey, string>`, so a MISSING key already fails `tsc`. These
// cases cover what the type cannot see: a key that exists but renders nothing, which
// would ship a blank tab label or an empty lane heading. The Claude Desktop keys arrived
// through a hand-resolved merge conflict, so they get an explicit guard.
test("every locale defines a non-empty value for each Claude Desktop key", () => {
  const en = DICTS.en;
  const desktopKeys = (Object.keys(en) as Array<keyof typeof en>).filter(
    k => k.startsWith("claudeDesktop.") || k.startsWith("claude.tab"),
  );
  expect(desktopKeys.length).toBeGreaterThan(50);

  const blank: string[] = [];
  for (const locale of LOCALES) {
    const dict = DICTS[locale];
    for (const key of desktopKeys) {
      if (!(dict[key] ?? "").trim()) blank.push(`${locale}:${key}`);
    }
  }
  expect(blank).toEqual([]);
});

test("locale key sets stay identical to the English source", () => {
  const en = Object.keys(DICTS.en).sort();
  for (const locale of LOCALES.filter(l => l !== "en")) {
    const other = Object.keys(DICTS[locale]).sort();
    expect(`${locale}:${other.length}`).toBe(`${locale}:${en.length}`);
    expect(other).toEqual(en);
  }
});
