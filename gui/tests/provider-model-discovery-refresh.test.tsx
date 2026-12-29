import { expect, test } from "bun:test";
import { installDom } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import ProviderModelDiscovery from "../src/components/provider-workspace/ProviderModelDiscovery";
import { buildConnectionProbeKey } from "../src/components/provider-workspace/use-provider-probe-state";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";

/**
 * The manual "discover now" panel reads the recent arrivals once on mount and again from the
 * refresh answer. A slow mount read that lands after the refresh must not put the pre-refresh
 * list back, or the models the refresh just reported vanish under its own success line.
 */

test.each(["success", "conflict"] as const)("manual discovery renders the %s response", async outcome => {
  const dom = installDom({ navigatorLanguage: "en-US", saveGlobals: ["fetch"], createHost: true });
  const testWindow = dom.window;
  const container = dom.host;
  let releaseInitial!: (response: Response) => void;
  dom.setFetch((async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/model-discovery")) return new Promise<Response>(resolve => { releaseInitial = resolve; });
    if (url.endsWith("/api/model-discovery/refresh")) {
      if (outcome === "conflict") {
        return Response.json({ code: "discovery_in_progress", error: "server-provided text" }, { status: 409 });
      }
      return Response.json({
        ok: true, discovery: { status: "ok" }, liveModelCount: 2,
        newArrivals: [{ id: "fresh-model", at: "2026-11-12T00:00:00Z", state: "enabled" }],
        recentArrivals: [
          { id: "old-model", at: "2026-11-01T00:00:00Z", state: "enabled" },
          { id: "fresh-model", at: "2026-11-12T00:00:00Z", state: "enabled" },
        ],
      });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch);

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(container);
      root.render(<LanguageProvider><ProviderModelDiscovery apiBase="http://localhost" provider="live" /></LanguageProvider>);
    });
    const button = container.querySelector("button") as unknown as HTMLButtonElement;
    await act(async () => { button.click(); });
    await act(async () => { await new Promise(resolve => testWindow.setTimeout(resolve, 0)); });
    if (outcome === "conflict") {
      expect(container.querySelector('[role="status"]')?.textContent).toBe("Model discovery is already in progress. Try again shortly.");
      expect(button.disabled).toBe(false);
      await act(async () => {
        releaseInitial(Response.json({ recentArrivals: { live: [{ id: "old-model", at: "2026-11-01T00:00:00Z" }] } }));
        await new Promise(resolve => testWindow.setTimeout(resolve, 0));
      });
      expect(container.textContent).toContain("old-model");
      return;
    }
    expect(container.textContent).toContain("fresh-model");

    // The mount read answers last, with the roster from before the refresh.
    await act(async () => {
      releaseInitial(Response.json({ recentArrivals: { live: [{ id: "old-model", at: "2026-11-01T00:00:00Z" }] } }));
      await new Promise(resolve => testWindow.setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("fresh-model");
    expect(container.textContent).toContain("old-model");
  } finally {
    await dom.teardown(root);
  }
});

test("a change in server-side Vertex verification discards a retained connection probe", () => {
  const item = { name: "google-vertex", adapter: "google", baseUrl: "https://aiplatform.googleapis.com" } as WorkspaceItem;
  const verified = buildConnectionProbeKey("http://localhost", { ...item, vertexCredentialVerified: true });
  const lapsed = buildConnectionProbeKey("http://localhost", { ...item, vertexCredentialVerified: false });
  expect(lapsed).not.toBe(verified);
  expect(buildConnectionProbeKey("http://localhost", item)).toBe(lapsed);
});
