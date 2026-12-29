import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { setClientResourceData } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import IntegrationsOverview from "../src/pages/integrations/IntegrationsOverview";

let dom: DomHarness;
let testWindow: Window;
let container: HTMLElement;
let root: Root | null = null;
let mountCount = 0;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function hermesStatus(state: "stale" | "current") {
  return {
    clientId: "hermes" as const,
    state,
    installed: true,
    configPath: "/tmp/home/.hermes/config.yaml",
    snapshotCount: 1,
    retentionDegraded: false,
  };
}

function applyPlan() {
  return {
    version: 1,
    clientId: "hermes",
    operation: "apply",
    state: "stale",
    foreignEdit: "none",
    changes: [
      { kind: "replace", path: "providers.opencodex" },
      { kind: "snapshot", path: "$snapshot" },
      { kind: "ownership", path: "$ownership" },
      { kind: "journal", path: "$journal" },
    ],
    fingerprint: `p1:${"1".repeat(32)}`,
    canApply: true,
    willChange: true,
  };
}

beforeEach(() => {
  dom = installDom({ url: "http://localhost/#integrations", navigatorLanguage: "en-US", windowGlobals: ["sessionStorage"], saveGlobals: ["fetch"], createHost: true });
  testWindow = dom.window;
  container = dom.host;
});

afterEach(async () => {
  await dom.teardown(root);
  root = null;
});

test("a completed file reapply restores focus to the card title when its trigger was removed while the dialog was open", async () => {
  mountCount += 1;
  const apiBase = `http://ocx-reapply-focus-${mountCount}.invalid`;
  let hermesState: "stale" | "current" = "stale";
  let resolvePut: ((response: Response) => void) | null = null;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/api/client-integrations/preview")) return json(applyPlan());
    if (url.includes("/journal")) return json({ operations: [] });
    if (url.includes("/api/startup-health")) return json({ routingInjected: false, status: "native", recommendedCommand: null });
    if (url.includes("/api/keys")) return json({ keys: [] });
    if (url.includes("/api/claude-desktop/status")) {
      return json({ desiredEnabled: false, installed: false, observedKind: "absent", applied: false, stale: false, activeProfile: null, appliedAt: null });
    }
    if (url.includes("/api/native-integrations")) return json({ clients: [] });
    if (url.includes("/api/claude-code")) return json({ enabled: false });
    if (url.includes("/api/grok")) return json({ present: false, models: [] });
    if (method === "PUT") return new Promise<Response>(resolve => { resolvePut = resolve; });
    return json({ clients: [hermesStatus(hermesState)] });
  }) as typeof fetch;
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: mockFetch });
  Object.defineProperty(testWindow, "fetch", { configurable: true, value: mockFetch });

  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><IntegrationsOverview apiBase={apiBase} active /></LanguageProvider>);
  });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 30)); });

  const card = () => container.querySelector(".integration-card[data-client='hermes']")!;
  const pill = () => card().querySelector<HTMLButtonElement>("button.integration-badge-action");
  const trigger = pill()!;
  expect(trigger.textContent?.trim()).toBe("Update needed");

  // Cancelling while the card is still stale returns focus to the pill and leaves it actionable.
  await act(async () => { trigger.focus(); trigger.click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 30)); });
  const closeBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".integration-consequence-dialog button"))
    .find(button => (button.textContent ?? "").trim() === "Close")!;
  await act(async () => { closeBtn.click(); });
  expect(container.querySelector(".integration-consequence-dialog")).toBeNull();
  expect(trigger.isConnected).toBe(true);
  expect(testWindow.document.activeElement).toBe(trigger as never);

  // Re-open via the pill, then let a status read remove the pill before the apply PUT finishes.
  await act(async () => { pill()!.focus(); pill()!.click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 30)); });
  const dialog = container.querySelector(".integration-consequence-dialog")!;
  const confirmBtn = dialog.querySelector<HTMLButtonElement>(".modal-actions .btn-primary")!;
  await act(async () => { confirmBtn.focus(); confirmBtn.click(); });

  hermesState = "current";
  await act(async () => {
    setClientResourceData(`integration-states:${apiBase}`, [hermesStatus("current")]);
  });
  expect(trigger.isConnected).toBe(false);
  expect(pill()).toBeNull();
  expect(dialog.contains(testWindow.document.activeElement as never)).toBe(true);

  expect(resolvePut).not.toBeNull();
  await act(async () => {
    resolvePut!(json({ ok: true, clientId: "hermes", changed: true, state: "current", message: "applied" }));
  });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 30)); });
  expect(container.querySelector(".integration-consequence-dialog")).toBeNull();
  expect(testWindow.document.activeElement).toBe(card().querySelector(".integration-card-link") as never);
});
