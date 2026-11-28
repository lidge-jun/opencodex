import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { I18nContext, LOCALES, detectInitial, interpolate, setActiveLocale, useI18n, type Locale, type TFn, type TKey, type Vars } from "./shared";
import { EN_CATALOG, getCatalogOrFallback, getLoadedCatalog, loadLocaleCatalog, type Catalog } from "./loader";

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => {
    const initial = detectInitial();
    setActiveLocale(initial);
    return initial;
  });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [catalog, setCatalog] = useState<Catalog>(() => getCatalogOrFallback(locale));
  const requestSeqRef = useRef(0);
  const pendingLoadRef = useRef<{ locale: Locale; promise: Promise<Catalog> } | null>(null);

  const setLocale = useCallback((next: Locale) => {
    setActiveLocale(next);
    setLocaleState(next);
    const cached = getLoadedCatalog(next);
    if (cached) {
      pendingLoadRef.current = null;
      setCatalog(cached);
    } else {
      // Bump attempt counter so re-selecting a previously failed locale re-runs the effect
      // and applies the recovered catalog once it resolves.
      setLoadAttempt(attempt => attempt + 1);
      // Begin fetching immediately on user selection and hand the same promise to the effect
      // so a fast failure is never double-fetched on commit.
      const promise = loadLocaleCatalog(next);
      void promise.catch(() => {});
      pendingLoadRef.current = { locale: next, promise };
    }
  }, []);

  useEffect(() => {
    const meta = LOCALES.find(l => l.code === locale) ?? LOCALES[0];
    document.documentElement.lang = meta.htmlLang;
    try { localStorage.setItem("ocx-lang", locale); } catch { /* ignore */ }

    const seq = ++requestSeqRef.current;
    const pending = pendingLoadRef.current;
    pendingLoadRef.current = null;
    const cached = getLoadedCatalog(locale);
    if (cached) {
      setCatalog(cached);
      return;
    }

    let cancelled = false;
    const promise = pending && pending.locale === locale ? pending.promise : loadLocaleCatalog(locale);
    void promise.then(
      loaded => {
        if (!cancelled && requestSeqRef.current === seq) {
          setCatalog(loaded);
        }
      },
      () => {
        if (!cancelled && requestSeqRef.current === seq) {
          setCatalog(EN_CATALOG);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [locale, loadAttempt]);

  const t: TFn = useCallback(
    (key, vars) => interpolate(catalog[key] ?? EN_CATALOG[key] ?? key, vars),
    [catalog],
  );
  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function Trans({ k, cmd, vars }: { k: TKey; cmd: string; vars?: Vars }) {
  const { t } = useI18n();
  const [pre, post = ""] = t(k, vars).split("{cmd}");
  return <>{pre}<code className="chip">{cmd}</code>{post}</>;
}
