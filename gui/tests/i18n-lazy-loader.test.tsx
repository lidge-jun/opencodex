import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, Suspense, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createBootScreen } from "../src/boot-screen";
import { DICTS, LOCALES, getActiveLocale, localeDisplayName, useI18n, type Locale } from "../src/i18n/shared";
import {
  EN_CATALOG,
  LOCALE_NATIVE_NAMES,
  LOCALE_UPTIME_UNITS,
  catalogValue,
  getCatalogOrFallback,
  getLoadedCatalog,
  loadLocaleCatalog,
  resetLocaleCacheForTest,
  setLocaleLoaderOverrideForTest,
  type Catalog,
} from "../src/i18n/loader";
import { LanguageProvider } from "../src/i18n/provider";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("i18n static metadata parity", () => {
  test("static native-name map matches DICTS[locale]['lang.nativeName'] for all 12 locales", () => {
    const mapKeys = Object.keys(LOCALE_NATIVE_NAMES).sort();
    const localeCodes = LOCALES.map(locale => locale.code).sort();
    expect(mapKeys).toEqual(localeCodes);

    for (const { code } of LOCALES) {
      expect(LOCALE_NATIVE_NAMES[code]).toBe(DICTS[code]["lang.nativeName"]);
      expect(localeDisplayName(code)).toBe(DICTS[code]["lang.nativeName"]);
    }
  });

  test("static uptime unit map matches DICTS uptime keys for all 12 locales", () => {
    for (const { code } of LOCALES) {
      expect(LOCALE_UPTIME_UNITS[code]).toEqual({
        day: DICTS[code]["uptime.day"],
        hour: DICTS[code]["uptime.hour"],
        minute: DICTS[code]["uptime.minute"],
        second: DICTS[code]["uptime.second"],
      });
    }
  });
});

describe("lazy locale loader", () => {
  beforeEach(() => {
    setLocaleLoaderOverrideForTest(null);
    resetLocaleCacheForTest();
  });

  afterEach(() => {
    setLocaleLoaderOverrideForTest(null);
    resetLocaleCacheForTest();
  });

  test("English catalog is synchronously cached with lab overrides applied", () => {
    expect(getLoadedCatalog("en")).toBe(EN_CATALOG);
    expect(EN_CATALOG["lab.detailEvents"]).toBe(DICTS.en["lab.detailEvents"]);
    expect(getLoadedCatalog("fr")).toBeUndefined();
    expect(getCatalogOrFallback("fr")).toBe(EN_CATALOG);
    expect(catalogValue("fr", "nav.providers")).toBe(DICTS.en["nav.providers"]);
  });

  test("dynamically loads non-English catalogs, overlays lab translations, and caches them", async () => {
    const loaded = await loadLocaleCatalog("ja");
    expect(loaded["nav.providers"]).toBe(DICTS.ja["nav.providers"]);
    expect(loaded["lab.title"]).toBe(DICTS.ja["lab.title"]);
    expect(getLoadedCatalog("ja")).toBe(loaded);
    expect(catalogValue("ja", "nav.providers")).toBe(DICTS.ja["nav.providers"]);
  });

  test("deduplicates concurrent in-flight loads for the same locale", async () => {
    let calls = 0;
    const gate = deferred<Catalog>();
    setLocaleLoaderOverrideForTest(() => {
      calls += 1;
      return gate.promise;
    });

    const first = loadLocaleCatalog("de");
    const second = loadLocaleCatalog("de");
    expect(calls).toBe(1);
    expect(first).toBe(second);

    gate.resolve(DICTS.de);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(DICTS.de);
    expect(b).toBe(DICTS.de);
  });

  test("failed loads clear in-flight tracking without poisoning the cache so retries succeed", async () => {
    let attempt = 0;
    setLocaleLoaderOverrideForTest(async locale => {
      attempt += 1;
      if (attempt === 1) throw new Error(`network failure for ${locale}`);
      return DICTS[locale];
    });

    await expect(loadLocaleCatalog("ru")).rejects.toThrow("network failure for ru");
    expect(getLoadedCatalog("ru")).toBeUndefined();
    expect(getCatalogOrFallback("ru")).toBe(EN_CATALOG);

    const recovered = await loadLocaleCatalog("ru");
    expect(recovered["nav.providers"]).toBe(DICTS.ru["nav.providers"]);
    expect(getLoadedCatalog("ru")).toBe(recovered);
  });
});

describe("LanguageProvider async race and error handling", () => {
  const domGlobals = ["document", "window", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
  let previousDom: Record<(typeof domGlobals)[number], PropertyDescriptor | undefined>;
  let win: Window;
  let root: Root | null = null;
  let switchLocale!: (next: Locale) => void;

  function Harness() {
    const { locale, setLocale, t } = useI18n();
    useEffect(() => {
      switchLocale = setLocale;
    }, [setLocale]);
    return (
      <div>
        <span data-locale>{locale}</span>
        <span data-label>{t("nav.providers")}</span>
        <span data-lab>{t("lab.title")}</span>
      </div>
    );
  }

  beforeEach(() => {
    setLocaleLoaderOverrideForTest(null);
    resetLocaleCacheForTest();
    previousDom = Object.fromEntries(
      domGlobals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
    ) as typeof previousDom;
    win = new Window({ url: "http://localhost/" });
    Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
    Object.defineProperties(globalThis, {
      document: { configurable: true, value: win.document },
      window: { configurable: true, value: win },
      navigator: { configurable: true, value: win.navigator },
      localStorage: { configurable: true, value: win.localStorage },
      IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
      root = null;
    }
    setLocaleLoaderOverrideForTest(null);
    resetLocaleCacheForTest();
    for (const key of domGlobals) {
      const desc = previousDom[key];
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    await win.happyDOM?.close?.();
  });

  async function mountHarness(): Promise<HTMLElement> {
    const host = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(host);
      root.render(
        <LanguageProvider>
          <Harness />
        </LanguageProvider>,
      );
    });
    return host;
  }

  test("ignores stale async resolution when switching locales rapidly", async () => {
    const frGate = deferred<Catalog>();
    const deGate = deferred<Catalog>();
    setLocaleLoaderOverrideForTest(locale => {
      if (locale === "fr") return frGate.promise;
      if (locale === "de") return deGate.promise;
      return Promise.resolve(DICTS[locale]);
    });

    const host = await mountHarness();
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.en["nav.providers"]);

    await act(async () => {
      switchLocale("fr");
    });
    await act(async () => {
      switchLocale("de");
    });

    // Newer selection ("de") settles first.
    await act(async () => {
      deGate.resolve(DICTS.de);
      await deGate.promise;
    });
    expect(host.querySelector("[data-locale]")?.textContent).toBe("de");
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.de["nav.providers"]);

    // Older selection ("fr") settles late and must NOT overwrite "de".
    await act(async () => {
      frGate.resolve(DICTS.fr);
      await frGate.promise;
    });
    expect(host.querySelector("[data-locale]")?.textContent).toBe("de");
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.de["nav.providers"]);
  });

  test("ignores stale async resolution when switching back to English", async () => {
    const frGate = deferred<Catalog>();
    setLocaleLoaderOverrideForTest(() => frGate.promise);

    const host = await mountHarness();
    await act(async () => {
      switchLocale("fr");
    });
    await act(async () => {
      switchLocale("en");
    });
    await act(async () => {
      frGate.resolve(DICTS.fr);
      await frGate.promise;
    });

    expect(host.querySelector("[data-locale]")?.textContent).toBe("en");
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.en["nav.providers"]);
  });

  test("invalidates an in-flight locale immediately in setLocale before effects flush", async () => {
    const frGate = deferred<Catalog>();
    setLocaleLoaderOverrideForTest(() => frGate.promise);

    const host = await mountHarness();
    await act(async () => {
      switchLocale("fr");
    });

    let activeBeforeEffectFlush: Locale | null = null;
    await act(async () => {
      switchLocale("en");
      frGate.resolve(DICTS.fr);
      await frGate.promise;
      await Promise.resolve();
      activeBeforeEffectFlush = getActiveLocale();
    });

    expect(activeBeforeEffectFlush).toBe("en");
    expect(host.querySelector("[data-locale]")?.textContent).toBe("en");
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.en["nav.providers"]);
    expect(win.document.documentElement.lang).toBe("en");
  });

  test("keeps displayed locale, catalog, and documentElement.lang consistent while loading an uncached locale", async () => {
    const jaGate = deferred<Catalog>();
    setLocaleLoaderOverrideForTest(locale => {
      if (locale === "ja") return jaGate.promise;
      return Promise.resolve(DICTS[locale]);
    });

    const host = await mountHarness();
    await act(async () => {
      switchLocale("de");
      await Promise.resolve();
    });
    expect(host.querySelector("[data-locale]")?.textContent).toBe("de");
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.de["nav.providers"]);
    expect(win.document.documentElement.lang).toBe("de");

    // Start loading uncached Japanese — displayed locale, copy, and <html lang> must all stay German until settled.
    await act(async () => {
      switchLocale("ja");
    });
    expect(host.querySelector("[data-locale]")?.textContent).toBe("de");
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.de["nav.providers"]);
    expect(win.document.documentElement.lang).toBe("de");

    // Commit locale, catalog, and <html lang> together once Japanese finishes loading.
    await act(async () => {
      jaGate.resolve(DICTS.ja);
      await jaGate.promise;
    });
    expect(host.querySelector("[data-locale]")?.textContent).toBe("ja");
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.ja["nav.providers"]);
    expect(win.document.documentElement.lang).toBe("ja");

    // Switching back to already-cached German happens immediately without waiting for async resolution.
    await act(async () => {
      switchLocale("de");
    });
    expect(host.querySelector("[data-locale]")?.textContent).toBe("de");
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.de["nav.providers"]);
    expect(win.document.documentElement.lang).toBe("de");
  });

  test("falls back cleanly to English when dynamic import fails without crashing", async () => {
    let shouldFail = true;
    setLocaleLoaderOverrideForTest(async locale => {
      if (shouldFail) throw new Error("chunk 503");
      return DICTS[locale];
    });

    const host = await mountHarness();
    // First load French successfully so we verify a subsequent failed switch falls back to English, not stale French.
    shouldFail = false;
    await act(async () => {
      switchLocale("fr");
      await Promise.resolve();
    });
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.fr["nav.providers"]);
    expect(win.document.documentElement.lang).toBe("fr");

    shouldFail = true;
    await act(async () => {
      switchLocale("ja");
      await Promise.resolve();
    });
    expect(host.querySelector("[data-locale]")?.textContent).toBe("en");
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.en["nav.providers"]);
    expect(host.querySelector("[data-lab]")?.textContent).toBe(DICTS.en["lab.title"]);
    expect(win.document.documentElement.lang).toBe("en");
  });

  test("re-selecting the same locale after a failed load retries and applies the recovered catalog", async () => {
    let shouldFail = true;
    let jaCalls = 0;
    setLocaleLoaderOverrideForTest(async locale => {
      if (locale === "ja") {
        jaCalls += 1;
        if (shouldFail) throw new Error("transient 503");
      }
      return DICTS[locale];
    });

    const host = await mountHarness();
    await act(async () => {
      switchLocale("ja");
      await Promise.resolve();
    });
    expect(jaCalls).toBe(1);
    expect(host.querySelector("[data-locale]")?.textContent).toBe("en");
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.en["nav.providers"]);
    expect(win.document.documentElement.lang).toBe("en");

    // Network recovers; selecting the failed locale again must retry and apply Japanese.
    shouldFail = false;
    await act(async () => {
      switchLocale("ja");
      await Promise.resolve();
    });
    expect(jaCalls).toBe(2);
    expect(host.querySelector("[data-locale]")?.textContent).toBe("ja");
    expect(host.querySelector("[data-label]")?.textContent).toBe(DICTS.ja["nav.providers"]);
    expect(host.querySelector("[data-lab]")?.textContent).toBe(DICTS.ja["lab.title"]);
    expect(win.document.documentElement.lang).toBe("ja");
  });

  test("createBootScreen awaits parallel locale load before first mount with stable t identity", async () => {
    win.localStorage.setItem("ocx-lang", "ja");
    const localeGate = deferred<Catalog>();
    const screenGate = deferred<{ default: () => ReturnType<typeof Harness> }>();
    let localeStarted = false;
    let screenStarted = false;
    const seenLabels: string[] = [];
    let tEffectRuns = 0;

    setLocaleLoaderOverrideForTest(locale => {
      expect(locale).toBe("ja");
      localeStarted = true;
      return localeGate.promise;
    });

    function BootProbe() {
      const { locale, t } = useI18n();
      const label = t("nav.providers");
      seenLabels.push(label);
      useEffect(() => {
        tEffectRuns += 1;
      }, [t]);
      return <span data-boot-label={`${locale}:${label}`}>{label}</span>;
    }

    const BootScreen = createBootScreen(() => {
      screenStarted = true;
      return screenGate.promise;
    });
    // Both downloads begin immediately in parallel before mount.
    expect(localeStarted).toBe(true);
    expect(screenStarted).toBe(true);

    const host = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(host);
      root.render(
        <Suspense fallback={null}>
          <BootScreen />
        </Suspense>,
      );
    });

    // Screen resolves first while locale is still in flight — must NOT mount English flash.
    await act(async () => {
      screenGate.resolve({ default: BootProbe as unknown as () => ReturnType<typeof Harness> });
      await screenGate.promise;
    });
    expect(seenLabels).toEqual([]);
    expect(host.querySelector("[data-boot-label]")).toBeNull();

    // Locale settles — mounts directly in Japanese and keeps `t` stable (single effect run).
    await act(async () => {
      localeGate.resolve(DICTS.ja);
      await localeGate.promise;
    });
    expect(host.querySelector("[data-boot-label]")?.textContent).toBe(DICTS.ja["nav.providers"]);
    expect(seenLabels).toEqual([DICTS.ja["nav.providers"]]);
    expect(tEffectRuns).toBe(1);
  });

  test("createBootScreen falls back cleanly to English when initial locale chunk rejects", async () => {
    win.localStorage.setItem("ocx-lang", "ja");
    setLocaleLoaderOverrideForTest(async () => {
      throw new Error("offline");
    });

    function BootProbe() {
      const { t } = useI18n();
      return <span data-boot-fallback>{t("nav.providers")}</span>;
    }

    const BootScreen = createBootScreen(() => Promise.resolve({ default: BootProbe }));
    const host = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(host);
      root.render(
        <Suspense fallback={null}>
          <BootScreen />
        </Suspense>,
      );
      await Promise.resolve();
    });

    expect(host.querySelector("[data-boot-fallback]")?.textContent).toBe(DICTS.en["nav.providers"]);
  });
});
