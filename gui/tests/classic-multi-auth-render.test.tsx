import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { createServer } from "vite";

// Load the page through Vite's actual classic overlay, including transitive imports.
const gui = join(import.meta.dir, "..");
const vite = await createServer({ configFile: join(gui, "vite.classic.config.ts"), server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
afterAll(async () => { await vite.close(); });

test("classic Multi-auth shows the accounts in its Ultra Fast card when the advanced settings open", async () => {
  const page = new Window({ url: "http://localhost/classic/" });
  const keys = ["window", "document", "navigator", "localStorage", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const originalFetch = globalThis.fetch;
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : Reflect.get(page, key) });
  globalThis.fetch = (async input => {
    const path = new URL(String(input), page.location.href).pathname;
    if (path === "/api/codex-auth/accounts") return Response.json({ accounts: [
      { id: "main-id", isMain: true, email: "m***@example.com" },
      { id: "two", isMain: false, alias: "Second account", email: "t***@example.com" },
    ] });
    if (path === "/api/codex-auth/active") return Response.json({ activeCodexAccountId: null });
    if (path === "/api/config") return Response.json({ providers: { openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool" } } });
    if (path === "/api/settings") return Response.json({ ultraFastTier: true, ultraFastAccountIds: ["two"], ultraFastAccountIdsInvalid: false });
    return Response.json({});
  }) as typeof fetch;
  let root: import("react-dom/client").Root | undefined;
  try {
    const { default: CodexSetMultiauth } = await vite.ssrLoadModule(join(gui, "classic/src/pages/codex-set-multiauth.tsx"));
    const { LanguageProvider } = await vite.ssrLoadModule(join(gui, "src/i18n/provider.tsx"));
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => { root!.render(<LanguageProvider><CodexSetMultiauth apiBase="" /></LanguageProvider>); });
    const until = async (ready: () => unknown) => { for (let i = 0; i < 200 && !ready(); i++) await act(async () => { await Bun.sleep(10); }); };
    // The card is part of the advanced settings, which start closed.
    const advanced = () => [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find(button => button.textContent?.includes("Advanced"));
    await until(advanced);
    await act(async () => { advanced()!.click(); });
    await until(() => container.querySelector(".codex-ultrafast-account"));
    const accounts = [...container.querySelectorAll(".codex-ultrafast-account")];
    expect(accounts.map(row => row.querySelector("input")!.checked)).toEqual([false, true]);
    expect(accounts[1]!.textContent).toContain("Second account");
  } finally {
    if (root) await act(async () => root!.unmount());
    globalThis.fetch = originalFetch;
    page.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
  // Vite transforms the whole classic page on the first load, which takes long on a busy machine.
}, 60_000);
