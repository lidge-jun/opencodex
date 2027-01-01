import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { readSessionListCache } from "../src/session-list-cache";
import { isUsageReadFailure, readUsageMetadata, readUsageResponseJson, UsageReadFailedError } from "../src/usage-summary-resource";
import { DashboardOverviewHead } from "../src/pages/dashboard-overview-head";
import ProviderWorkspaceShell from "../src/components/provider-workspace/ProviderWorkspaceShell";
import AddProviderModal from "../src/components/AddProviderModal";
import ApiKeys from "../src/pages/ApiKeys";

let dom: DomHarness;
let host: HTMLElement, root: Root | null;
let usageBody: Record<string, unknown>, keysBody: Record<string, unknown>;
let hold = false;
const partial = { usageIncomplete: true, usageIncompleteReason: "oversized_rows" };
const warning = "Some usage records could not be included";

beforeEach(() => {
  clearClientResourceStoresForTests();
  dom = installDom({ lang: "en", windowGlobals: ["sessionStorage"], saveGlobals: ["fetch"], createHost: true });
  host = dom.host;
  root = null; hold = false;
  usageBody = { ...partial, providers: [], models: [] };
  keysBody = { ...partial, keys: [], authMatrix: [{ endpoint: "/v1/models", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" }] };
  dom.setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (hold) return new Promise<Response>((_resolve, reject) => {
      if (init?.signal?.aborted) reject(new Error("aborted"));
      else init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    const path = String(input);
    const body = path.includes("/api/usage?") ? usageBody
      : path.endsWith("/api/keys") ? keysBody
      : path.endsWith("/api/models") ? []
      : path.endsWith("/v1/models") ? { data: [] }
      : path.endsWith("/api/selected-models") ? { selected: {}, available: {}, liveModelCounts: {} }
      : path.includes("/api/provider-quotas") ? { reports: [] }
      : path.endsWith("/api/oauth/providers") ? { providers: [] }
      : path.endsWith("/api/provider-presets") ? { providers: [{ id: "test", label: "Test", adapter: "openai-chat", baseUrl: "https://example.test", auth: "key" }] }
      : {};
    return Response.json(body);
  }) as typeof fetch);
});

afterEach(async () => {
  try {
    await dom.unmount(root);
  } finally {
    try {
      clearClientResourceStoresForTests();
    } finally {
      await dom.teardown();
    }
  }
});

async function mount(node: ReactNode, expected = warning) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => { root ??= createRoot(host); root.render(<LanguageProvider>{node}</LanguageProvider>); });
  const deadline = Date.now() + 5_000;
  while (!host.textContent?.includes(expected) && Date.now() < deadline) {
    await act(async () => { await new Promise<void>(resolve => setImmediate(resolve)); });
  }
  expect(host.textContent, "expected usage notice must finish rendering").toContain(expected);
}
async function remountFromCache(node: ReactNode) {
  await act(async () => { root!.unmount(); }); root = null;
  clearClientResourceStoresForTests(); hold = true;
  await mount(node);
}

test("metadata reader preserves positive diagnostics without inferring completeness or copying fields", () => {
  for (const value of [null, {}, { usageIncomplete: false }, { usageIncomplete: "true" }]) expect(readUsageMetadata(value)).toEqual({});
  expect(readUsageMetadata({ ...partial, models: [1], token: "private" })).toEqual(partial);
  expect(readUsageMetadata({ usageIncomplete: true, usageIncompleteReason: "future_reason" })).toEqual({ usageIncomplete: true });
  for (const count of [0, -1, 0.5, NaN, Infinity, "1", true, null]) {
    expect(readUsageMetadata({ usageLedgerFull: "true", usageSummaryOnlyRequests: count })).toEqual({});
  }
  const ledger = { usageLedgerFull: true, usageSummaryOnlyRequests: 2 };
  expect(readUsageMetadata({ ...ledger, ...partial, token: "private" })).toEqual({ ...ledger, ...partial });
});

test("legacy successful error envelopes are not accepted as measured usage", () => {
  expect(isUsageReadFailure({ error: "read_failed", summary: { requests: 0 } })).toBe(true);
  for (const value of [null, {}, { error: "future_error" }, { error: true }]) {
    expect(isUsageReadFailure(value)).toBe(false);
  }
});

test("usage response admission classifies both current HTTP 500 and legacy HTTP 200 read failures", async () => {
  for (const status of [200, 500]) {
    await expect(readUsageResponseJson(Response.json({ error: "read_failed" }, { status })))
      .rejects.toBeInstanceOf(UsageReadFailedError);
  }
  await expect(readUsageResponseJson(Response.json({ summary: { requests: 0 } })))
    .resolves.toEqual({ summary: { requests: 0 } });
});

test("Dashboard warns even when no readable requests remain", async () => {
  const overview = (metadata: object) => <DashboardOverviewHead locale="en" health={null} providers={[]}
    usage30d={{ ...metadata, summary: { requests: 0, totalTokens: 0, coverageRatio: 0 } } as never}
    usageLoading={false} healthLoading={false} startupHealth={null} projectConfigWarnings={[]} />;
  await mount(overview(partial));
  const full = "The usage ledger is full";
  const totals = "Usage totals include requests whose details could not be saved to disk.";
  await mount(overview({ usageLedgerFull: true }), full);
  expect(host.textContent).not.toContain(totals);
  expect(host.textContent).not.toContain(warning);
  await mount(overview({ usageSummaryOnlyRequests: 2 }), totals);
  expect(host.textContent).not.toContain(full);
  await mount(overview({ ...partial, usageLedgerFull: true, usageSummaryOnlyRequests: 2 }));
  expect(host.textContent).toContain(full);
  expect(host.textContent).toContain(totals);
});

test("provider usage projection retains incomplete metadata through a cache-only revisit", async () => {
  usageBody = { ...partial, providers: [{ provider: "test", requests: 7, totalTokens: 123 }], models: [] };
  const node = <ProviderWorkspaceShell apiBase="/provider" providers={{ test: { adapter: "openai-chat", authMode: "key", baseUrl: "https://example.test" } } as never}
    defaultProvider="test" selectedName={null} onSelect={() => {}} onAddProvider={() => {}} />;
  await mount(node);
  expect(host.textContent).toContain(warning);
  const cached = readSessionListCache<Record<string, unknown>>("ocx.providers.usage.v2:/provider");
  expect(cached).toMatchObject({ ...partial, totals: { test: { requests: 7, totalTokens: 123 } } });
  await remountFromCache(node);
  expect(host.textContent).toContain(warning);
});

test("provider catalog explains that its usage ranking can be incomplete without any readable rows", async () => {
  await mount(<AddProviderModal apiBase="/add" existingNames={[]} onClose={() => {}} onAdded={() => {}} />);
  expect(host.textContent).toContain(warning);
});

test("API key fetch and session cache retain incomplete metadata even without attribution or keys", async () => {
  const node = <ApiKeys apiBase="/keys" />;
  await mount(node);
  expect(host.textContent).toContain(warning);
  const cached = readSessionListCache<Record<string, unknown>>("ocx.apikeys.list.v2:/keys");
  expect(cached).toMatchObject({ ...partial, keys: [] });
  expect(cached).not.toHaveProperty("attributionSince");
  await remountFromCache(node);
  expect(host.textContent).toContain(warning);
});
