import { en, type TKey } from "./en";
import { de } from "./de";
import { fr } from "./fr";
import { ko } from "./ko";
import { zh } from "./zh";
import { zhTW } from "./zh-TW";
import { ru } from "./ru";
import { ja } from "./ja";
import { tr } from "./tr";
import { vi } from "./vi";
import { pt } from "./pt";
import { es } from "./es";
import { LAB_CATALOG_OVERRIDES, type LabLocale } from "./lab-translations";
import { localeDisplayName } from "./loader";

/** React-free locale catalog registry for formatters and other shared helpers. */
export type Locale = LabLocale;

function withLabTranslations(locale: Locale, catalog: Record<TKey, string>): Record<TKey, string> {
  return { ...catalog, ...LAB_CATALOG_OVERRIDES[locale] };
}

/**
 * CL-05 translations are overlaid centrally so the compatibility surface cannot regress to
 * copied English values in a locale catalog. The locale parity test still validates the base
 * catalogs; this overlay is deliberately limited to the closed `lab.*` namespace.
 */
export const DICTS: Record<Locale, Record<TKey, string>> = {
  en: /*#__PURE__*/ withLabTranslations("en", en),
  de: /*#__PURE__*/ withLabTranslations("de", de),
  fr: /*#__PURE__*/ withLabTranslations("fr", fr),
  ko: /*#__PURE__*/ withLabTranslations("ko", ko),
  zh: /*#__PURE__*/ withLabTranslations("zh", zh),
  "zh-TW": /*#__PURE__*/ withLabTranslations("zh-TW", zhTW),
  ru: /*#__PURE__*/ withLabTranslations("ru", ru),
  ja: /*#__PURE__*/ withLabTranslations("ja", ja),
  tr: /*#__PURE__*/ withLabTranslations("tr", tr),
  vi: /*#__PURE__*/ withLabTranslations("vi", vi),
  pt: /*#__PURE__*/ withLabTranslations("pt", pt),
  es: /*#__PURE__*/ withLabTranslations("es", es),
};

export { localeDisplayName };

export function catalogValue(locale: Locale, key: TKey): string {
  return DICTS[locale][key];
}

export type { TKey };
