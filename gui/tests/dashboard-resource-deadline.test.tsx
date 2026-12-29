import { expect, test } from "bun:test";
import { installDom } from "./helpers/dom-harness";
import { act, useEffect } from "react";
import { LanguageProvider } from "../src/i18n/provider";
import { useDashboardData } from "../src/pages/use-dashboard-data";
import { clearClientResourceStoresForTests } from "../src/client-resource";

test("a controlled overview deadline marks retained dashboard data stale", async () => {
  const originalTimeout = globalThis.setTimeout;
  let deadline: (() => void) | undefined;
  let stall = false;
  let started = false;
  const dom = installDom({
    windowGlobals: ["sessionStorage"],
    globals: {
      setTimeout: (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (stall && ms === 30_000 && !deadline) deadline = () => callback(...args);
        return originalTimeout(callback, ms, ...args);
      },
    },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith("/api/system/health")) {
        if (stall) {
          started = true;
          return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true }));
        }
        return Response.json({ status: "ok", version: "fixture", uptime: 10 });
      }
      if (path.endsWith("/api/providers") || path.endsWith("/api/models")) return Response.json([]);
      return new Response(null, { status: 404 });
    }) as typeof fetch,
    createHost: true,
  });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "hidden" });
  clearClientResourceStoresForTests();
  let data: ReturnType<typeof useDashboardData> | undefined;
  function Probe() {
    const snapshot = useDashboardData("/deadline");
    useEffect(() => { data = snapshot; }, [snapshot]);
    return <span>{snapshot.error ? "stale" : "fresh"}:{snapshot.health?.version}</span>;
  }
  const { createRoot } = await import("react-dom/client");
  const host = dom.host;
  const root = createRoot(host);
  const waitFor = async (predicate: () => boolean) => {
    const until = Date.now() + 5000;
    while (!predicate()) {
      if (Date.now() >= until) throw new Error("dashboard fixture did not settle");
      await act(async () => { await new Promise<void>(resolve => setImmediate(resolve)); });
    }
  };
  try {
    await act(async () => { root.render(<LanguageProvider><Probe /></LanguageProvider>); });
    await waitFor(() => data?.health?.version === "fixture");
    expect(host.textContent).toBe("fresh:fixture");
    stall = true;
    await act(async () => { data!.refreshDashboard(); });
    await waitFor(() => started && deadline !== undefined);
    await act(async () => { deadline!(); });
    await waitFor(() => data?.error === true);
    expect(host.textContent).toBe("stale:fixture");
    expect(data!.connectionFailure).toBe("unavailable");
  } finally {
    await dom.unmount(root);
    clearClientResourceStoresForTests();
    await dom.teardown();
  }
});

test("switching proxy targets cannot carry Desktop context into a failed new target", async () => {
  const dom = installDom({
    windowGlobals: ["sessionStorage"],
    fetch: (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/old/api/startup-health") return Response.json({ status: "protected", diagnosticStale: false,
        routingKind: "opencodex-local", desktop: { owned: true, loginState: "enabled" } });
      if (path === "/new/api/startup-health") return new Response(null, { status: 500 });
      return new Response(null, { status: 404 });
    }) as typeof fetch,
    createHost: true,
  });
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "hidden" });
  clearClientResourceStoresForTests();
  let data: ReturnType<typeof useDashboardData> | undefined;
  function Probe({ target }: { target: string }) {
    const snapshot = useDashboardData(target);
    useEffect(() => { data = snapshot; }, [snapshot]);
    return <span>{snapshot.startupHealth ?? "pending"}</span>;
  }
  const { createRoot } = await import("react-dom/client");
  const host = dom.host;
  const root = createRoot(host);
  const waitFor = async (predicate: () => boolean) => {
    const until = Date.now() + 5000;
    while (!predicate()) {
      if (Date.now() >= until) throw new Error("startup target fixture did not settle");
      await act(async () => { await new Promise<void>(resolve => setImmediate(resolve)); });
    }
  };
  try {
    await act(async () => { root.render(<LanguageProvider><Probe target="/old" /></LanguageProvider>); });
    await waitFor(() => data?.startupHealth === "protected");
    await act(async () => { root.render(<LanguageProvider><Probe target="/new" /></LanguageProvider>); });
    await waitFor(() => data?.startupHealth === "error");
    expect(host.textContent).toBe("error");
  } finally {
    await dom.unmount(root);
    clearClientResourceStoresForTests();
    await dom.teardown();
  }
});
