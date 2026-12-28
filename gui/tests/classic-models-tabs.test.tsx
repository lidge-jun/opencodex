import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { resolveClassicOverlay } from "../classic-overlay";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { clearClientResourceStoresForTests } from "../src/client-resource";

// Apply the bundle's overlay to imports from both classic and shared modules.
Bun.plugin({
  name: "classic-models-tabs-overlay-test",
  setup(build) {
    build.onLoad({ filter: /gui[\\/](?:classic[\\/])?src[\\/].*\.tsx?$/ }, async ({ path }) => {
      const source = readFileSync(path, "utf8");
      const matches = [...source.matchAll(/(from\s+["'])(\.[^"']+)(["'])/g)];
      const replacements = await Promise.all(matches.map(async match => {
        const resolved = await resolveClassicOverlay(match[2]!, path, async (specifier, importer) =>
          ({ id: Bun.resolveSync(specifier, dirname(importer)) }));
        if (!resolved) throw new Error(`Cannot resolve classic import ${match[2]} from ${path}`);
        return match[1] + resolved.id.replaceAll("\\", "/") + match[3];
      }));
      let index = 0;
      const contents = source.replace(/(from\s+["'])(\.[^"']+)(["'])/g, () => replacements[index++]!);
      return { contents, loader: path.endsWith(".tsx") ? "tsx" : "ts" };
    });
  },
});

const Models = (await import("../classic/src/pages/Models")).default;
const keys = ["document", "window", "navigator", "localStorage", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<string, unknown>, page: Window, root: Root | undefined;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  clearClientResourceStoresForTests();
  previous = Object.fromEntries(keys.map(key => [key, Reflect.get(globalThis, key)]));
  page = new Window({ url: "http://localhost/classic/#models/overall" });
  page.localStorage.setItem("ocx-lang", "en");
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true,
    value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : Reflect.get(page, key),
  });
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  globalThis.fetch = originalFetch;
  clearClientResourceStoresForTests();
  page.close();
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] });
});

test("classic Models renders only its four classic tabs with labels and falls back from #models/overall", async () => {
  globalThis.fetch = (async input => {
    const url = String(input);
    if (url.includes("/api/models")) return Response.json([{ provider: "anthropic", id: "claude", namespaced: "anthropic/claude" }]);
    if (url.includes("/api/provider-context-caps")) return Response.json({ providers: {} });
    if (url.includes("/api/providers")) return Response.json([{ name: "anthropic", disabled: false }]);
    if (url.includes("/api/selected-models")) return Response.json({ selected: {} });
    if (url.includes("/api/combos")) return Response.json([]);
    if (url.includes("/api/config")) return Response.json({ providers: {} });
    if (url.includes("/api/shadow-call-settings")) return Response.json({ enabled: true });
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<LanguageProvider><Models apiBase="" reportRestart={() => undefined} /></LanguageProvider>); });
  for (let attempt = 0; attempt < 50 && !host.querySelector(".models-workspace-root") && !host.textContent?.includes("Page failed to load"); attempt++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  }

  const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  expect(tabs.map(tab => tab.id)).toEqual([
    "models-tab-catalog",
    "models-tab-combos",
    "models-tab-routing",
    "models-tab-compatibility",
  ]);
  for (const tab of tabs) {
    expect(tab.textContent?.trim().length).toBeGreaterThan(0);
    const panelId = tab.getAttribute("aria-controls");
    expect(panelId && host.querySelector(`#${panelId}`)).not.toBeNull();
  }
  expect(host.querySelector("#models-tab-catalog")?.getAttribute("aria-selected")).toBe("true");
  expect(host.querySelector(".page-sub")?.textContent?.trim().length).toBeGreaterThan(0);
});
