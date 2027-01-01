import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { I18nContext, LOCALES, detectInitial, interpolate, setActiveLocale, useI18n, type Locale, type TFn, type TKey, type Vars } from "./translation-context";
import { EN_CATALOG, getLoadedCatalog, loadLocaleCatalog, type Catalog } from "./loader";

interface DisplayedLocaleState {
  locale: Locale;
  catalog: Catalog;
}

function initialDisplayedState(requested: Locale): DisplayedLocaleState {
  const cached = getLoadedCatalog(requested);
  if (cached) {
    return { locale: requested, catalog: cached };
  }
  return { locale: "en", catalog: EN_CATALOG };
}

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [requestedLocale, setRequestedLocale] = useState<Locale>(() => detectInitial());
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [displayed, setDisplayed] = useState<DisplayedLocaleState>(() => {
    const initial = initialDisplayedState(requestedLocale);
    setActiveLocale(initial.locale);
    return initial;
  });
  const requestSeqRef = useRef(0);
  const pendingLoadRef = useRef<{ locale: Locale; promise: Promise<Catalog> } | null>(null);

  const commitDisplayed = useCallback((nextLocale: Locale, nextCatalog: Catalog) => {
    setActiveLocale(nextLocale);
    setDisplayed(prev =>
      prev.locale === nextLocale && prev.catalog === nextCatalog
        ? prev
        : { locale: nextLocale, catalog: nextCatalog },
    );
  }, []);

  const setLocale = useCallback((next: Locale) => {
    // Invalidate completions from the previous selection before state/effects flush.
    requestSeqRef.current += 1;
    setRequestedLocale(next);
    const cached = getLoadedCatalog(next);
    if (cached) {
      pendingLoadRef.current = null;
      commitDisplayed(next, cached);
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
  }, [commitDisplayed]);

  useEffect(() => {
    setActiveLocale(displayed.locale);
    const meta = LOCALES.find(l => l.code === displayed.locale) ?? LOCALES[0];
    document.documentElement.lang = meta.htmlLang;
  }, [displayed.locale]);

  useEffect(() => {
    try { localStorage.setItem("ocx-lang", requestedLocale); } catch { /* ignore */ }

    const seq = ++requestSeqRef.current;
    const pending = pendingLoadRef.current;
    pendingLoadRef.current = null;
    let cancelled = false;
    // A cached catalog still commits through the promise callback: the effect only synchronizes
    // with the loader, and setState inside an effect body would cascade a second render.
    const cached = getLoadedCatalog(requestedLocale);
    const promise = cached
      ? Promise.resolve(cached)
      : pending && pending.locale === requestedLocale
        ? pending.promise
        : loadLocaleCatalog(requestedLocale);
    void promise.then(
      loaded => {
        if (!cancelled && requestSeqRef.current === seq) {
          commitDisplayed(requestedLocale, loaded);
        }
      },
      () => {
        if (!cancelled && requestSeqRef.current === seq) {
          commitDisplayed("en", EN_CATALOG);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [requestedLocale, loadAttempt, commitDisplayed]);

  const t: TFn = useCallback(
    (key, vars) => interpolate(displayed.catalog[key] ?? EN_CATALOG[key] ?? key, vars),
    [displayed.catalog],
  );
  const value = useMemo(
    () => ({ locale: displayed.locale, setLocale, t }),
    [displayed.locale, setLocale, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function Trans({ k, cmd, vars }: { k: TKey; cmd: string; vars?: Vars }) {
  const { t } = useI18n();
  const [pre, post = ""] = t(k, vars).split("{cmd}");
  return <>{pre}<code className="chip">{cmd}</code>{post}</>;
}
