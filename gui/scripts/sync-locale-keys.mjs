/**
 * Copy missing English keys into the other locales (to be translated before shipping) and put every
 * key in its domain module. A key from a shared copy table counts as present, because those tables
 * always hold all locales.
 */
import { fileURLToPath } from "node:url";
import { fixLocaleLayout } from "../../scripts/lib/i18n-locale-files.ts";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const { plan } = await fixLocaleLayout(repoRoot, { seedMissingFromEnglish: true });
if (plan.blocking.length > 0) {
  for (const error of plan.blocking) console.error(error.detail);
  process.exit(1);
}
for (const [locale, keys] of plan.seeded) {
  if (locale !== "en") console.log(keys.length === 0 ? `${locale}: up to date` : `${locale}: added ${keys.length} keys`);
}
