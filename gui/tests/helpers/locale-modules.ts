/**
 * Source text of one locale's domain modules, for checks that assembled objects cannot make, such as
 * a key written twice. For a key or a value, import `DICTS` or the locale entry.
 */
export async function readLocaleModules(locale: string): Promise<string> {
  const directory = new URL(`../../src/i18n/locales/${locale}/`, import.meta.url);
  const names = [...new Bun.Glob("*.ts").scanSync({ cwd: Bun.fileURLToPath(directory) })].sort();
  if (names.length === 0) throw new Error(`No locale modules for "${locale}"`);
  return (await Promise.all(names.map(name => Bun.file(new URL(name, directory)).text()))).join("\n");
}
