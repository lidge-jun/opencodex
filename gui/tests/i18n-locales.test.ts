import { describe, expect, test } from "bun:test";
import { domainExportName, LOCALE_DOMAINS } from "../../scripts/lib/i18n-domains";
import {
  DICTS,
  LOCALES,
  localeDisplayName,
  detectInitial,
} from "../src/i18n/translation-context";
import { en } from "../src/i18n/en";
import { formatUptime } from "../src/formatUptime";
import { readLocaleModules } from "./helpers/locale-modules";
import { statusCodeInfo } from "../src/status-codes";

describe("i18n locale contracts", () => {
  test("LOCALES and DICTS contain exactly the same locales", () => {
    const localeCodes = LOCALES.map(locale => locale.code).sort();
    const dictCodes = Object.keys(DICTS).sort();

    expect(dictCodes).toEqual(localeCodes);
    expect(new Set(localeCodes).size).toBe(localeCodes.length);

    for (const locale of LOCALES) {
      expect(locale.htmlLang.length).toBeGreaterThan(0);
      expect("name" in locale).toBe(false);
    }
  });

  test("Vietnamese locale is registered", () => {
    expect(LOCALES.some(locale => locale.code === "vi")).toBe(true);
    expect(DICTS.vi["lang.nativeName"]).toBe("Tiếng Việt");
  });

  test("Brazilian Portuguese locale is registered", () => {
    expect(LOCALES.find(locale => locale.code === "pt")?.htmlLang).toBe("pt-BR");
    expect(DICTS.pt["lang.nativeName"]).toBe("Português");
  });

  test("every locale has a catalog-backed display name", () => {
    for (const { code } of LOCALES) {
      const displayName = DICTS[code]["lang.nativeName"];

      expect(displayName.trim().length).toBeGreaterThan(0);
      expect(localeDisplayName(code)).toBe(displayName);
    }
  });

  test("every locale catalog has exactly the English key set", () => {
    const expectedKeys = Object.keys(en).sort();

    for (const { code } of LOCALES) {
      const actualKeys = Object.keys(DICTS[code]).sort();
      expect(actualKeys).toEqual(expectedKeys);
    }
  });

  test("every locale preserves interpolation placeholders exactly", () => {
    const placeholderRe = /\{([a-zA-Z0-9_]+)\}/g;
    const mismatches: string[] = [];

    for (const { code } of LOCALES) {
      if (code === "en") continue;

      for (const key of Object.keys(en) as Array<keyof typeof en>) {
        const enValue = en[key];
        const localeValue = DICTS[code][key];

        const enPlaceholders = [...enValue.matchAll(placeholderRe)]
          .map(match => match[1])
          .sort();

        const localePlaceholders = [...localeValue.matchAll(placeholderRe)]
          .map(match => match[1])
          .sort();

        if (
          enPlaceholders.length !== localePlaceholders.length ||
          enPlaceholders.some(
            (placeholder, index) => placeholder !== localePlaceholders[index],
          )
        ) {
          mismatches.push(
            `${code}.${key}: en=[${enPlaceholders.join(",")}] locale=[${localePlaceholders.join(",")}]`,
          );
        }
      }
    }

    expect(mismatches).toEqual([]);
  });

  test("stored-key reveal notice preserves pairing and trusted Tailscale authorization", () => {
    const key = "api.key.revealDenied";
    const missingTailscale = LOCALES
      .filter(({ code }) => !DICTS[code][key].includes("Tailscale"))
      .map(({ code }) => code);

    expect(missingTailscale).toEqual([]);
    expect(en[key]).toContain("operator-authorized session");
    expect(en[key]).toContain("Pair this browser");
    expect(en[key]).toContain("trusted Tailscale identity");
  });

  test("locale source files contain no duplicate dictionary keys", async () => {
    const duplicates: string[] = [];
    const englishKeys: string[] = [];
    for (const domain of Object.keys(LOCALE_DOMAINS)) {
      const module = await import(`../src/i18n/locales/en/${domain}.ts`);
      englishKeys.push(...Object.keys(module[domainExportName(domain)]));
    }
    englishKeys.sort();

    for (const { code } of LOCALES) {
      const text = await readLocaleModules(code);

      const keyRe = /^\s*"([^"]+)":/gm;
      const seen = new Set<string>();

      for (const match of text.matchAll(keyRe)) {
        const key = match[1];

        if (seen.has(key)) {
          duplicates.push(`${code}.${key}`);
        } else {
          seen.add(key);
        }
      }

      expect([...seen].sort(), code).toEqual(englishKeys);
    }

    expect(duplicates).toEqual([]);
  });

  test("formatUptime uses catalog units for every locale", () => {
    for (const { code } of LOCALES) {
      const day = DICTS[code]["uptime.day"];
      const hour = DICTS[code]["uptime.hour"];
      const minute = DICTS[code]["uptime.minute"];
      const second = DICTS[code]["uptime.second"];

      expect(formatUptime(45, code)).toBe(`45${second}`);
      expect(formatUptime(300, code)).toBe(`5${minute}`);
      expect(formatUptime(3600, code)).toBe(`1${hour}`);
      expect(formatUptime(3660, code)).toBe(`1${hour} 1${minute}`);
      expect(formatUptime(86400, code)).toBe(`1${day}`);
      expect(formatUptime(90000, code)).toBe(`1${day} 1${hour}`);
    }
  });

  test("detectInitial recognizes every supported navigator locale", () => {
    const originalNavigator = Object.getOwnPropertyDescriptor(
      globalThis,
      "navigator",
    );
    const originalStorage = Object.getOwnPropertyDescriptor(
      globalThis,
      "localStorage",
    );

    try {
      Object.defineProperty(globalThis, "localStorage", {
        value: {
          getItem: () => null,
          setItem: () => {},
          removeItem: () => {},
        },
        configurable: true,
        writable: true,
      });

      for (const { code, htmlLang } of LOCALES) {
        Object.defineProperty(globalThis, "navigator", {
          value: { language: htmlLang },
          configurable: true,
          writable: true,
        });

        expect(detectInitial()).toBe(code);
      }
    } finally {
      if (originalNavigator) {
        Object.defineProperty(globalThis, "navigator", originalNavigator);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }

      if (originalStorage) {
        Object.defineProperty(globalThis, "localStorage", originalStorage);
      } else {
        Reflect.deleteProperty(globalThis, "localStorage");
      }
    }
  });

  test("detectInitial maps French regional navigator locales to French", () => {
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

    try {
      Object.defineProperty(globalThis, "localStorage", {
        value: { getItem: () => null },
        configurable: true,
      });

      for (const language of ["fr", "fr-FR", "fr-CA", "fr-BE", "fr-CH"]) {
        Object.defineProperty(globalThis, "navigator", {
          value: { language },
          configurable: true,
        });
        expect(detectInitial()).toBe("fr");
      }
    } finally {
      if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
      if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });

  test("detectInitial recognizes every supported stored locale", () => {
    const originalStorage = Object.getOwnPropertyDescriptor(
      globalThis,
      "localStorage",
    );

    let storedLocale: string | null = null;

    try {
      Object.defineProperty(globalThis, "localStorage", {
        value: {
          getItem: (key: string) =>
            key === "ocx-lang" ? storedLocale : null,
          setItem: (_key: string, value: string) => {
            storedLocale = value;
          },
          removeItem: () => {
            storedLocale = null;
          },
        },
        configurable: true,
        writable: true,
      });

      for (const { code } of LOCALES) {
        storedLocale = code;
        expect(detectInitial()).toBe(code);
      }
    } finally {
      if (originalStorage) {
        Object.defineProperty(globalThis, "localStorage", originalStorage);
      } else {
        Reflect.deleteProperty(globalThis, "localStorage");
      }
    }
  });
});

test("Turkish connection and usage scope copy never falls back to English", () => {
  // Key parity alone missed the English copies originally shipped on these surfaces.
  // These namespaces contain interface prose, not model IDs or product names.
  const keys = (Object.keys(en) as (keyof typeof en)[]).filter(key =>
    key.startsWith("connection.")
    || key.startsWith("usage.source.")
    || key.startsWith("usage.scope.")
    || key === "usage.hubOffline",
  );
  expect(keys.length).toBeGreaterThan(0);
  const untranslated = keys.filter(key => DICTS.tr[key] === en[key]);
  expect(untranslated).toEqual([]);
});

test("Turkish request pacing describes spacing requests rather than accelerating them", () => {
  expect(DICTS.tr["pws.completion.request_pacing"]).toContain("İstek aralığı");
  expect(DICTS.tr["pws.completion.request_pacing"]).not.toContain("hızlandırma");
});

test("Portuguese status, reference time, home navigation and Remote Link roles retain their meaning", () => {
  expect(DICTS.pt["pws.allSystemsOk"]).toBe("Tudo funcionando normalmente");
  expect(DICTS.pt["lab.col.asOf"]).toBe("Data de referência");
  expect(DICTS.pt["nav.goHome"]).toBe("Ir para o painel");
  for (const key of ["compactionRouting.comboWarning", "compactionRouting.comboWarningScoped"] as const) {
    expect(DICTS.pt[key]).toContain("um ou mais provedores de destino podem receber a conversa");
    expect(DICTS.pt[key]).toContain("pode repetir");
  }
  for (const prefix of ["link", "remoteLink"] as const) {
    expect(DICTS.pt[`${prefix}.role.home`]).toBe("Home");
    expect(DICTS.pt[`${prefix}.role.child`]).toBe("Child");
  }
  for (const value of Object.values(DICTS.pt)) expect(value).not.toMatch(/\\["']/);
});

test("statusCodeInfo returns localized specific and generic HTTP errors for all 12 locales and regional tags", () => {
  expect(statusCodeInfo(200, "en")).toBeNull();
  for (const { code, htmlLang } of LOCALES) {
    for (const tag of [code, htmlLang]) {
      expect(statusCodeInfo(401, tag)?.label.trim().length, `${tag}:401`).toBeGreaterThan(0);
      expect(statusCodeInfo(418, tag)?.label.trim().length, `${tag}:418`).toBeGreaterThan(0);
      expect(statusCodeInfo(599, tag)?.label.trim().length, `${tag}:599`).toBeGreaterThan(0);
      if (code !== "en") {
        expect(statusCodeInfo(401, tag)?.label, `${tag}:401`).not.toBe(statusCodeInfo(401, "en")?.label);
        expect(statusCodeInfo(599, tag)?.label, `${tag}:599`).not.toBe(statusCodeInfo(599, "en")?.label);
      }
    }
  }
  expect(statusCodeInfo(401, "es-MX")?.label).toBe(statusCodeInfo(401, "es")?.label);
  expect(statusCodeInfo(401, "fr-CA")?.label).toBe(statusCodeInfo(401, "fr")?.label);
  expect(statusCodeInfo(401, "zh-HK")?.label).toBe(statusCodeInfo(401, "zh-TW")?.label);
  expect(statusCodeInfo(401, "de-AT")?.label).toBe(statusCodeInfo(401, "de")?.label);
});
