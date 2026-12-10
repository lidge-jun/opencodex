import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { clearClientResourceStoresForTests } from "../src/client-resource";

// Resolve classic imports the same way as the classic Vite overlay.
const classicRoot = join(import.meta.dir, "../classic/src");
const sharedRoot = join(import.meta.dir, "../src");
Bun.plugin({
  name: "classic-models-overlay-test",
  setup(build) {
    build.onLoad({ filter: /gui[\\/]classic[\\/]src[\\/].*\.tsx$/ }, ({ path }) => {
      const contents = readFileSync(path, "utf8").replace(/(from\s+["'])(\.[^"']+)(["'])/g, (_match, prefix: string, specifier: string, quote: string) => {
        const shared = join(sharedRoot, path.slice(classicRoot.length + 1), "..", specifier);
        for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
          const candidate = shared + suffix;
          const classic = join(classicRoot, candidate.slice(sharedRoot.length + 1));
          if (existsSync(classic)) return prefix + classic.replaceAll("\\", "/") + quote;
          if (existsSync(candidate)) return prefix + candidate.replaceAll("\\", "/") + quote;
        }
        throw new Error(`Cannot resolve classic import ${specifier} from ${path}`);
      });
      return { contents, loader: "tsx" };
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
  page = new Window({ url: "http://localhost/classic/#models" });
  page.localStorage.setItem("ocx-lang", "en");
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true,
    value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : Reflect.get(page, key) });
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  globalThis.fetch = originalFetch;
  clearClientResourceStoresForTests();
  page.close();
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] });
});

test("classic Models renders its catalog and shadow provider controls", async () => {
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
  await act(async () => { root!.render(<LanguageProvider><Models apiBase="" /></LanguageProvider>); });
  for (let attempt = 0; attempt < 50 && !host.querySelector(".models-workspace-root") && !host.textContent?.includes("Page failed to load"); attempt++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  }
  expect(host.textContent).not.toContain("Page failed to load");
  expect(host.querySelector(".models-workspace-root")).not.toBeNull();
  expect(host.querySelector('[aria-label="Follow the chat\'s provider: anthropic"]')).not.toBeNull();
});
