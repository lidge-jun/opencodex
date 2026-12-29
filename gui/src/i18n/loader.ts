import { en, type TKey } from "./en";
import { LAB_EN_CATALOG_OVERRIDES, type LabLocale } from "./lab-en-overrides";
import { loadChunk } from "../lib/chunk-recovery";

export type Locale = LabLocale;
export type Catalog = Record<TKey, string>;

/**
 * English catalog with CL-05 lab overrides applied synchronously as the entry fallback.
 */
export const EN_CATALOG: Catalog = { ...en, ...LAB_EN_CATALOG_OVERRIDES };

/**
 * Tiny static native-name table so the language picker never pulls all 12 full locale catalogs
 * into the initial bundle. Verified against `DICTS[locale]["lang.nativeName"]` by unit tests.
 */
export const LOCALE_NATIVE_NAMES: Record<Locale, string> = {
  en: "English",
  de: "Deutsch",
  fr: "Français",
  ko: "한국어",
  zh: "中文",
  "zh-TW": "繁體中文",
  ru: "Русский",
  ja: "日本語",
  tr: "Türkçe",
  vi: "Tiếng Việt",
  pt: "Português",
  es: "Español",
};

/**
 * Compact uptime unit table so `formatUptime` stays synchronous for every locale without
 * pulling the 5 MB full catalog registry into the entry chunk. Verified against `DICTS` by test.
 */
export const LOCALE_UPTIME_UNITS: Record<
  Locale,
  { readonly day: string; readonly hour: string; readonly minute: string; readonly second: string }
> = {
  en: { day: "d", hour: "h", minute: "m", second: "s" },
  de: { day: "T", hour: "Std", minute: "Min", second: "Sek" },
  fr: { day: "j", hour: "h", minute: "min", second: "s" },
  ko: { day: "일", hour: "시간", minute: "분", second: "초" },
  zh: { day: "天", hour: "小时", minute: "分钟", second: "秒" },
  "zh-TW": { day: "天", hour: "小時", minute: "分鐘", second: "秒" },
  ru: { day: "д", hour: "ч", minute: "мин", second: "с" },
  ja: { day: "日", hour: "時間", minute: "分", second: "秒" },
  tr: { day: " gün", hour: " saat", minute: " dk", second: " sn" },
  vi: { day: "ng", hour: "g", minute: "p", second: "g" },
  pt: { day: "d", hour: "h", minute: "m", second: "s" },
  es: { day: "d", hour: "h", minute: "m", second: "s" },
};

/** Native language names shown by the language picker, kept inside i18n rather than UI metadata. */
export function localeDisplayName(locale: Locale): string {
  return LOCALE_NATIVE_NAMES[locale];
}

type NonEnglishLocale = Exclude<Locale, "en">;
export type LocaleCatalogLoader = (locale: NonEnglishLocale) => Promise<Catalog>;

const BASE_LOCALE_IMPORTERS: Record<NonEnglishLocale, () => Promise<Catalog>> = {
  de: () => import("./de").then(m => m.de),
  fr: () => import("./fr").then(m => m.fr),
  ko: () => import("./ko").then(m => m.ko),
  zh: () => import("./zh").then(m => m.zh),
  "zh-TW": () => import("./zh-TW").then(m => m.zhTW),
  ru: () => import("./ru").then(m => m.ru),
  ja: () => import("./ja").then(m => m.ja),
  tr: () => import("./tr").then(m => m.tr),
  vi: () => import("./vi").then(m => m.vi),
  pt: () => import("./pt").then(m => m.pt),
  es: () => import("./es").then(m => m.es),
};

async function defaultLoadNonEnglishCatalog(locale: NonEnglishLocale): Promise<Catalog> {
  const [base, lab] = await loadChunk(() => Promise.all([
    BASE_LOCALE_IMPORTERS[locale](),
    import("./lab-translations"),
  ]), { part: "locale:" + locale });
  return { ...base, ...lab.LAB_CATALOG_OVERRIDES[locale] };
}

let activeLoader: LocaleCatalogLoader = defaultLoadNonEnglishCatalog;

const loadedCatalogs = new Map<Locale, Catalog>([["en", EN_CATALOG]]);
const inflightLoads = new Map<Locale, Promise<Catalog>>();

/**
 * Dynamically loads and caches a locale catalog with `LAB_CATALOG_OVERRIDES` applied.
 * Concurrent calls for the same locale share one in-flight promise. Failed loads clear
 * their in-flight slot without poisoning the cache so retries can recover.
 */
export function loadLocaleCatalog(locale: Locale): Promise<Catalog> {
  const cached = loadedCatalogs.get(locale);
  if (cached) return Promise.resolve(cached);

  const inflight = inflightLoads.get(locale);
  if (inflight) return inflight;

  const pending = activeLoader(locale as NonEnglishLocale)
    .then(catalog => {
      loadedCatalogs.set(locale, catalog);
      return catalog;
    })
    .finally(() => {
      if (inflightLoads.get(locale) === pending) {
        inflightLoads.delete(locale);
      }
    });

  inflightLoads.set(locale, pending);
  return pending;
}

/** Synchronous lookup for a locale catalog if already loaded into memory. */
export function getLoadedCatalog(locale: Locale): Catalog | undefined {
  return loadedCatalogs.get(locale);
}

/** Synchronous catalog lookup returning the loaded locale catalog or the English fallback. */
export function getCatalogOrFallback(locale: Locale): Catalog {
  return loadedCatalogs.get(locale) ?? EN_CATALOG;
}

/** Synchronous single-key lookup using the loaded catalog if present, else English fallback. */
export function catalogValue(locale: Locale, key: TKey): string {
  const catalog = loadedCatalogs.get(locale);
  return catalog?.[key] ?? EN_CATALOG[key] ?? key;
}

/** Test-only hook to inject a deterministic async loader for race/failure tests. */
export function setLocaleLoaderOverrideForTest(loader: LocaleCatalogLoader | null): void {
  activeLoader = loader ?? defaultLoadNonEnglishCatalog;
}

/** Test-only hook to reset cached non-English catalogs and in-flight promises. */
export function resetLocaleCacheForTest(): void {
  loadedCatalogs.clear();
  loadedCatalogs.set("en", EN_CATALOG);
  inflightLoads.clear();
}

export type { TKey };
