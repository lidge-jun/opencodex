/**
 * vite.config.ts marks locale data as free of side effects by path. A data module that the rule misses
 * stays in the entry chunk with the strings of all locales, and nothing else fails.
 */
import { expect, test } from "bun:test";

test("the side-effect rule covers every i18n data module and no stateful one", async () => {
  const config = await Bun.file(new URL("../vite.config.ts", import.meta.url)).text();
  const source = /const PURE_I18N_DATA_RE =\s*\/(.+)\/\n/.exec(config)?.[1];
  expect(source).toBeDefined();
  const pure = new RegExp(source!);

  const root = Bun.fileURLToPath(new URL("../src/i18n/", import.meta.url));
  const modules = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: root })].map(path => path.replaceAll("\\", "/"));
  expect(modules.filter(path => path.startsWith("locales/")).length).toBeGreaterThan(200);
  expect(modules.filter(path => !pure.test(`/src/i18n/${path}`)).sort())
    .toEqual(["index.ts", "loader.ts", "provider.tsx", "translation-context.ts"]);
});
