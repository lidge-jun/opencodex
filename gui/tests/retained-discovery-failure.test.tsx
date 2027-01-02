import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import Models from "../src/pages/Models";
import ProviderOverview from "../src/components/provider-workspace/ProviderOverview";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";
import type { ProviderDiscoverySummary } from "../src/models-groups";

let dom: DomHarness;
let root: Root | undefined;
let discovery: ProviderDiscoverySummary;
let hasRows: boolean;

const rows = () => hasRows ? [{ provider: "proxy", id: "a", namespaced: "proxy/a", disabled: false }] : [];
const providers = () => [{ name: "proxy", liveModels: true, models: hasRows ? ["a"] : [], discovery }];

beforeEach(() => {
  clearClientResourceStoresForTests();
  dom = installDom({ url: "http://localhost/#models", navigatorLanguage: "en-US", windowGlobals: ["sessionStorage", "HTMLElement"], saveGlobals: ["fetch", "setInterval", "clearInterval"], createHost: true });
  root = undefined;
  discovery = { status: "failed", reason: "response_too_large" };
  hasRows = true;
  dom.setGlobal("setInterval", () => 1);
  dom.setGlobal("clearInterval", () => {});
  dom.setFetch((async (input: RequestInfo | URL) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path === "/api/models") return Response.json(rows());
    if (path === "/api/providers") return Response.json(providers());
    if (path === "/api/selected-models") return Response.json({ selected: {} });
    if (path === "/api/provider-context-caps") return Response.json({ caps: {} });
    if (path === "/api/subagent-models") return Response.json({ pickerAvailable: [], pickerOrder: [], pickerOrderMode: null });
    if (path === "/api/combos") return Response.json({ combos: [] });
    if (path === "/api/shadow-call-settings") return Response.json({ enabled: false, model: "" });
    if (path === "/api/v2") return Response.json({ enabled: false, multiAgentMode: "default" });
    if (path === "/api/provider-presets") return Response.json({ providers: [] });
    if (path === "/api/provider-request-pacing") return Response.json({ enabled: false, queued: 0, nextSlotInMs: 0 });
    if (path === "/api/protocols") return Response.json({ protocols: [] });
    return new Response(null, { status: 404 });
  }) as typeof fetch);
});

afterEach(async () => {
  try {
    await dom.unmount(root);
  } finally {
    clearClientResourceStoresForTests();
    await dom.teardown();
  }
});

async function render(node: ReactNode) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    if (!root) root = createRoot(dom.host);
    root.render(<LanguageProvider>{node}</LanguageProvider>);
  });
}

const oversized = "Model discovery response is too large.";

test("Models visibly reports an oversized response outside the toggle for retained models", async () => {
  for (const collapsed of [true, false]) {
    dom.window.localStorage.setItem("ocx-models-collapsed:v2", JSON.stringify(collapsed ? ["proxy"] : []));
    await render(<Models key={String(collapsed)} apiBase="http://localhost" reportRestart={() => {}} />);
    const card = dom.host.querySelector(".models-provider-card")!;
    expect(card).not.toBeNull();
    const toggle = card.querySelector(".models-provider-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe(String(!collapsed));
    const notices = [...card.querySelectorAll('[role="status"]')].filter(el => el.textContent === oversized);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.closest("button")).toBeNull();
  }
});

test("Models does not duplicate the discovery reason when no models remain", async () => {
  hasRows = false;
  dom.window.localStorage.setItem("ocx-models-collapsed:v2", "[]");
  await render(<Models apiBase="http://localhost" reportRestart={() => {}} />);
  const card = dom.host.querySelector(".models-provider-card")!;
  expect(card).not.toBeNull();
  const notices = [...card.querySelectorAll('[role="status"]')].filter(el => el.textContent?.includes(oversized));
  expect(notices).toHaveLength(1);
});

test("Models shows no discovery failure when discovery succeeds", async () => {
  discovery = { status: "ok" };
  await render(<Models apiBase="http://localhost" reportRestart={() => {}} />);
  const card = dom.host.querySelector(".models-provider-card")!;
  expect(card).not.toBeNull();
  expect(card.textContent).not.toContain(oversized);
  expect(card.textContent).not.toContain("Discovery failed");
});

test("Provider overview includes the oversized-response reason alongside retained models", async () => {
  const item: WorkspaceItem = {
    name: "proxy",
    adapter: "openai-chat",
    baseUrl: "https://example.test/v1",
    authMode: "key",
    hasApiKey: true,
    models: ["a"],
    discovery: { status: "failed", reason: "response_too_large" },
  };
  const modelRows = [{ provider: "proxy", id: "a", namespaced: "proxy/a", disabled: false }];
  await render(<ProviderOverview item={item} apiBase="http://localhost" modelRows={modelRows} modelRowsReady />);
  const step = dom.host.querySelector('[data-first-response-step="models"]')!;
  expect(step.getAttribute("data-step-state")).toBe("ready-discovery-failed");
  expect(step.textContent).toContain("1 retained model(s) enabled — live discovery failed");
  expect(step.textContent).toContain(oversized);

  await render(<ProviderOverview item={{ ...item, discovery: { status: "failed", reason: "network" } }} apiBase="http://localhost" modelRows={modelRows} modelRowsReady />);
  const other = dom.host.querySelector('[data-first-response-step="models"]')!;
  expect(other.textContent).toContain("1 retained model(s) enabled — live discovery failed");
  expect(other.textContent).not.toContain(oversized);
});
