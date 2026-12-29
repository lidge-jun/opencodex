import { NATIVE_MAIN_EN, type NativeMainTKey } from "./native-main/en";
import { NATIVE_MAIN_ES } from "./native-main/es";
import { NATIVE_MAIN_KO } from "./native-main/ko";
import { NATIVE_MAIN_DE } from "./native-main/de";
import { NATIVE_MAIN_FR } from "./native-main/fr";
import { NATIVE_MAIN_ZH } from "./native-main/zh";
import { NATIVE_MAIN_ZH_TW } from "./native-main/zh-TW";
import { NATIVE_MAIN_RU } from "./native-main/ru";
import { NATIVE_MAIN_JA } from "./native-main/ja";
import { NATIVE_MAIN_TR } from "./native-main/tr";
import { NATIVE_MAIN_VI } from "./native-main/vi";
import { NATIVE_MAIN_PT } from "./native-main/pt";

export { NATIVE_MAIN_EN, type NativeMainTKey };

/** Native-main copy is kept in one closed namespace, one module per locale in `native-main/`. */
export const NATIVE_MAIN_TRANSLATIONS = {
  en: NATIVE_MAIN_EN,
  es: NATIVE_MAIN_ES,
  ko: NATIVE_MAIN_KO,
  de: NATIVE_MAIN_DE,
  fr: NATIVE_MAIN_FR,
  zh: NATIVE_MAIN_ZH,
  "zh-TW": NATIVE_MAIN_ZH_TW,
  ru: NATIVE_MAIN_RU,
  ja: NATIVE_MAIN_JA,
  tr: NATIVE_MAIN_TR,
  vi: NATIVE_MAIN_VI,
  pt: NATIVE_MAIN_PT,
} satisfies Record<"en" | "de" | "fr" | "ko" | "zh" | "zh-TW" | "ru" | "ja" | "tr" | "vi" | "pt" | "es", Record<NativeMainTKey, string>>;
