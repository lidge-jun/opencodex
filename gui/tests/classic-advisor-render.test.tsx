import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { createServer } from "vite";

// Load the page through Vite's actual classic overlay, including transitive imports.
const gui = join(import.meta.dir, "..");
const vite = await createServer({ configFile: join(gui, "vite.classic.config.ts"), server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
afterAll(async () => { await vite.close(); });

test("classic Advisor renders its model selector after settings load", async () => {
  const page = new Window({ url: "http://localhost/classic/" });
  const keys = ["window", "document", "navigator", "localStorage", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = Object.fromEntries(keys.map(key => [key, Reflect.get(globalThis, key)]));
  const originalFetch = globalThis.fetch;
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : Reflect.get(page, key) });
  globalThis.fetch = (async input => {
    const path = new URL(String(input), page.location.href).pathname;
    if (path === "/api/advisor/settings") return Response.json({ settings: { enabled: false, model: "test/model", effort: "medium", policy: "manual", timeoutMs: 30000, contextSharingConsent: null }, runnable: true });
    if (path === "/api/models") return Response.json([{ namespaced: "test/model" }]);
    if (path === "/api/advisor/activity") return Response.json({ entries: [] });
    throw new Error(`Unexpected request: ${path}`);
  }) as typeof fetch;
  let root: import("react-dom/client").Root | undefined;
  try {
    const { default: Advisor } = await vite.ssrLoadModule(join(gui, "classic/src/pages/Advisor.tsx"));
    const { LanguageProvider } = await vite.ssrLoadModule(join(gui, "src/i18n/provider.tsx"));
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => { root!.render(<LanguageProvider><Advisor apiBase="" /></LanguageProvider>); });
    expect(container.querySelector("#advisor-model")).not.toBeNull();
    expect(container.textContent).toContain("test/model");
  } finally {
    if (root) await act(async () => root!.unmount());
    globalThis.fetch = originalFetch;
    page.close();
    for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] });
  }
});
