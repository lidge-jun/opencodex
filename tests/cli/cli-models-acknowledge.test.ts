import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { handleModelsRuntimeCommand } from "../../src/cli/models-runtime";
import type { CatalogDisposition } from "../../src/codex/convergence-types";
import { getDefaultConfig } from "../../src/config";
import { handleModelRoutes } from "../../src/server/management/model-routes";
import type { ManagementContext } from "../../src/server/management/context";
import { createTempHome, type TempHome } from "../helpers/temp-home";

let home: TempHome, output: ReturnType<typeof spyOn>, errors: ReturnType<typeof spyOn>;
beforeEach(() => {
  home = createTempHome("ocx-acknowledge-");
  output = spyOn(console, "log").mockImplementation(() => {}); errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { output.mockRestore(); errors.mockRestore(); home.remove(); });

const committed: CatalogDisposition = { status: "committed", changed: false, degraded: false, notices: [] };

/** The real model routes behind the CLI's transport, with persistence and catalog work stubbed. */
function proxy(catalog: CatalogDisposition = committed, dropWrites = false, removeAfterWrite = false) {
  const config = getDefaultConfig();
  config.providers = { vendor: { adapter: "openai-chat", baseUrl: "https://example.test/v1" }, quiet: { adapter: "openai-chat", baseUrl: "https://example.test/v1" } };
  const at = "2026-12-27T00:00:00.000Z";
  config.modelDiscovery = { recentArrivals: { vendor: [{ id: "new", at }, { id: "group/newer", at }], other: [{ id: "new", at }] } };
  // "other" stands for a provider that was removed while its arrivals stayed in the file.
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const deps = {
    baseUrl: "http://127.0.0.1:1",
    fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const call = { method: init?.method ?? "GET", path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(call);
      if (dropWrites && call.method === "POST") return Response.json({ ok: true, provider: "vendor", acknowledged: ["new"], catalogRefresh: catalog });
      const response = await handleModelRoutes({ url, req: new Request(url, init), config, version: "test",
        deps: { saveConfigPreservingClaudeCode: () => {} }, convergeCodexCatalog: async () => catalog } as unknown as ManagementContext);
      if (removeAfterWrite && call.method === "POST") { delete config.providers.vendor; delete config.modelDiscovery?.recentArrivals?.vendor; }
      return response!;
    },
  };
  const left = (provider: string) => config.modelDiscovery?.recentArrivals?.[provider]?.map(row => row.id);
  return { calls, left, run: (...args: string[]) => handleModelsRuntimeCommand("acknowledge", args, deps) };
}
const json = () => JSON.parse(output.mock.calls.flat().join("\n"));

describe("ocx models acknowledge", () => {
  test("clears only the named arrivals, including ids that contain a slash", async () => {
    const p = proxy();
    expect(await p.run("vendor/group/newer", "--json")).toBe(0);
    expect(p.calls.map(call => `${call.method} ${call.path}`)).toEqual(["GET /api/model-discovery", "POST /api/model-discovery/acknowledge", "GET /api/model-discovery"]);
    expect(p.calls[1]?.body).toEqual({ provider: "vendor", ids: ["group/newer"] });
    expect(p.left("vendor")).toEqual(["new"]); expect(p.left("other")).toEqual(["new"]);
    expect(json()).toEqual({ ok: true, provider: "vendor", acknowledged: ["group/newer"], remaining: 1, catalogRefresh: committed });
  });

  test("--provider clears that provider and then has nothing left to send", async () => {
    const p = proxy();
    expect(await p.run("--provider", "vendor")).toBe(0);
    expect(p.left("vendor")).toEqual([]); expect(p.left("other")).toEqual(["new"]);
    p.calls.length = 0; output.mockClear();
    expect(await p.run("--provider", "vendor", "--json")).toBe(0);
    expect(p.calls.map(call => call.method)).toEqual(["GET"]);
    expect(json()).toEqual({ ok: true, provider: "vendor", acknowledged: [], remaining: 0 });
  });

  test("a model outside the recent arrivals is refused without a write", async () => {
    const p = proxy();
    expect(await p.run("vendor/new", "vendor/typo", "--json")).toBe(4);
    expect(p.calls.map(call => call.method)).toEqual(["GET"]); expect(p.left("vendor")).toEqual(["new", "group/newer"]);
    expect(errors.mock.calls.flat().join(" ")).toContain("typo");
  });

  test("an unknown provider is refused, and a known one without arrivals has nothing to do", async () => {
    const p = proxy();
    expect(await p.run("--provider", "typo-provider", "--json")).toBe(4);
    expect(await p.run("typo-provider/new", "--json")).toBe(4);
    expect(output).not.toHaveBeenCalled();
    expect(await p.run("--provider", "quiet", "--json")).toBe(0);
    expect(p.calls.every(call => call.method === "GET")).toBe(true);
  });

  test("arrivals left behind by a removed provider can still be cleared", async () => {
    const p = proxy();
    expect(await p.run("other/new", "--json")).toBe(0);
    expect(p.left("other")).toEqual([]);
    expect(json()).toMatchObject({ acknowledged: ["new"], remaining: 0 });
  });

  test("a provider removed before the read-back has nothing left, so the write counts as confirmed", async () => {
    const p = proxy(committed, false, true);
    expect(await p.run("vendor/new", "--json")).toBe(0);
    expect(json()).toMatchObject({ acknowledged: ["new"], remaining: 0 });
    expect(json().verification).toBeUndefined();
  });

  test("an accepted write the list does not confirm exits 1", async () => {
    const p = proxy(committed, true);
    expect(await p.run("vendor/new", "--json")).toBe(1);
    expect(json()).toMatchObject({ acknowledged: [], verification: "unverified" });
  });

  test("a failed catalog refresh exits 1, and a machine without a catalog exits 0", async () => {
    const failed = proxy({ status: "failed", reason: "internal", retryable: false } as unknown as CatalogDisposition);
    expect(await failed.run("vendor/new")).toBe(1); expect(failed.left("vendor")).toEqual(["group/newer"]);
    expect(await proxy({ status: "skipped", reason: "catalog-unavailable", retryable: false }).run("vendor/new")).toBe(0);
  });

  test.each([
    [{ status: "skipped", reason: "busy", retryable: true }, "refresh is pending"],
    [{ status: "committed", changed: true, degraded: true, notices: ["provider-network"] }, "refresh was degraded"],
  ] as Array<[CatalogDisposition, string]>)("an incomplete catalog refresh %j clears the arrival, says so and exits 1", async (catalog, message) => {
    const p = proxy(catalog);
    expect(await p.run("vendor/new")).toBe(1);
    expect(p.left("vendor")).toEqual(["group/newer"]);
    expect(output.mock.calls.flat().join(" ")).toContain("acknowledged new");
    expect(output.mock.calls.flat().join(" ")).toContain(message);
    output.mockClear();
    expect(await p.run("vendor/group/newer", "--json")).toBe(1);
    expect(json()).toMatchObject({ acknowledged: ["group/newer"], catalogRefresh: catalog });
  });

  test.each([[], ["new"], ["/new"], ["vendor/"], ["vendor/new", "other/new"], ["vendor/new", "--provider", "vendor"], ["--provider", ""], ["vendor/new", "--all"]].map(args => [args]))(
    "%j is a usage error before any request", async args => {
      const p = proxy();
      expect(await p.run(...args, "--json")).toBe(2); expect(p.calls).toEqual([]);
    });
});
