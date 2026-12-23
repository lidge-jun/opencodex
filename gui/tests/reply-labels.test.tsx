import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { replyLabelLocales } from "../../src/combos/reply-label";
import { ReplyLabelSetting } from "../src/components/route-board/ReplyLabelSetting";
import { LanguageProvider } from "../src/i18n/provider";
import { DICTS, LOCALES } from "../src/i18n/shared";
import { observeReplyLabels, updateReplyLabels } from "../src/reply-label-settings";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test("all dashboard locales have a matching label language, switch and state", () => {
  expect([...replyLabelLocales].sort()).toEqual(LOCALES.map(l => l.code).sort());
  for (const { code } of LOCALES) {
    expect(DICTS[code]["replyLabels.title"]).toBeTruthy();
    expect(DICTS[code]["replyLabels.active"]).toContain("{language}");
    expect(DICTS[code]["replyLabels.sync"]).toContain("{language}");
  }
});

test("rapid language choices are serialized per hub and publish only the last confirmed value", async () => {
  const first = Promise.withResolvers<Response>();
  const calls: string[] = [];
  const seen: unknown[] = [];
  const stop = observeReplyLabels((base, result) => seen.push([base, result]));
  globalThis.fetch = (async (_url: unknown, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body));
    expect(Object.keys(body)).toEqual(["locale"]);
    calls.push(body.locale);
    return body.locale === "ja" ? first.promise : Response.json({ enabled: true, locale: body.locale });
  }) as typeof fetch;
  try {
    const a = updateReplyLabels("a", { locale: "ja" });
    const b = updateReplyLabels("a", { locale: "zh-TW" });
    await updateReplyLabels("b", { locale: "ko" });
    expect(calls).toEqual(["ja", "ko"]);
    first.resolve(Response.json({ enabled: true, locale: "ja" }));
    await Promise.all([a, b]);
    expect(calls).toEqual(["ja", "ko", "zh-TW"]);
    expect(seen).toEqual([["b", { enabled: true, locale: "ko" }], ["a", { enabled: true, locale: "zh-TW" }]]);
  } finally {
    stop();
  }
});

test("a second browser can see and explicitly change the hub language without toggling the feature", async () => {
  const globals = ["document", "window", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = globals.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  const win = new Window({ url: "http://localhost/#models/combos" });
  win.localStorage.setItem("ocx-lang", "en");
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value:
      key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? win : Reflect.get(win, key) });
  }
  const calls: unknown[] = [];
  const container = document.createElement("div");
  let root: Root | undefined;
  try {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push(body);
      if (calls.length === 1) return Response.json({ enabled: true, locale: "zh" });
      if (calls.length === 2) return Response.json({ enabled: true, locale: "en" });
      if (calls.length === 3) return Response.json({ enabled: false, locale: "ja" }, { status: 409 });
      return Response.json({ error: "unavailable" }, { status: 503 });
    }) as typeof fetch;
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(container);
      root.render(<LanguageProvider><ReplyLabelSetting apiBase="http://hub" /></LanguageProvider>);
    });
    const click = async (selector: string) => {
      await act(async () => { container.querySelector<HTMLButtonElement>(selector)!.click(); });
    };
    expect(calls).toEqual([null]);
    expect(container.textContent).toContain("On · 中文");
    await click("button.btn");
    expect(calls[1]).toEqual({ locale: "en" });
    expect(container.textContent).toContain("On · English");
    await click("button[role=switch]");
    expect(calls[2]).toEqual({ enabled: false, expectedEnabled: true, locale: "en" });
    expect(container.querySelector("[role=switch]")?.getAttribute("aria-checked")).toBe("false");
    expect(calls).toHaveLength(3);
    await click("button[role=switch]");
    expect(container.querySelector("[role=switch]")).toBeNull();
    expect(container.textContent).toContain(DICTS.en["replyLabels.unknown"]);
  } finally {
    await act(async () => { root?.unmount(); });
    win.close();
    globals.forEach((key, i) => {
      if (previous[i]) Object.defineProperty(globalThis, key, previous[i]!);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
});
