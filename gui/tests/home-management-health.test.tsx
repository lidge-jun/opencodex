import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import { DashboardEngineSelection } from "../src/pages/dashboard-engine-selection";
import Home from "../src/pages/Home";

let dom: DomHarness;
let root: Root | undefined;

beforeEach(() => {
  dom = installDom({ lang: "en", windowGlobals: ["sessionStorage"], saveGlobals: ["fetch"] });
  clearClientResourceStoresForTests();
});
afterEach(async () => {
  try {
    await dom.unmount(root);
  } finally {
    try {
      root = undefined;
      clearClientResourceStoresForTests();
    } finally {
      await dom.teardown();
    }
  }
});

/** A hub's management ingress: no unauthenticated /healthz, an authenticated health route. */
async function renderOnManagementIngress(health: Response): Promise<HTMLElement> {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/healthz")) return Response.json({ error: "Unknown endpoint: GET /healthz" }, { status: 404 });
    if (url.endsWith("/api/system/health")) return health.clone();
    if (url.includes("/api/logs")) return Response.json({ logs: [] });
    return Response.json({});
  }) as typeof fetch;
  const host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider><Home apiBase="http://hub-management" navigate={() => {}} onReloadCodex={() => {}} reloadingCodex={false} /></LanguageProvider>);
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  return host;
}

test("a healthy hub behind its management ingress is not reported as down (#8506)", async () => {
  const host = await renderOnManagementIngress(Response.json({ status: "ok", service: "opencodex", version: "2.100.2", uptime: 7260, pid: 4 }));
  expect(host.textContent).not.toContain("The proxy is not answering");
  expect(host.textContent).toContain("2h 1m");
});

test("a health route that refuses the session still means the proxy answered", async () => {
  const host = await renderOnManagementIngress(Response.json({ error: "unauthorized" }, { status: 401 }));
  expect(host.textContent).not.toContain("The proxy is not answering");
});

test("a health route that is gone still reports the proxy as down", async () => {
  const host = await renderOnManagementIngress(Response.json({ error: "unavailable" }, { status: 503 }));
  expect(host.textContent).toContain("The proxy is not answering");
});

test("DashboardEngineSelection preserves unknown future blocker kinds alongside known ones", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <DashboardEngineSelection
          health={{
            status: "ok",
            version: "2.100.0",
            uptime: 10,
            engineSelection: {
              requested: "rust",
              engine: "ts",
              blockers: [
                { kind: "version", id: "rust-engine", message: "Rust is unavailable." },
                { kind: "future_gate" as never, id: "custom-check", message: "Future gate active." },
              ],
            },
          }}
        />
      </LanguageProvider>,
    );
  });
  expect(host.textContent).toContain("version/rust-engine");
  expect(host.textContent).toContain("future_gate/custom-check");
  expect(host.textContent).toContain("Future gate active.");
});
