/** Codex and Claude Code finish an interrupted or foreign state in the request that switches them, so their switch must work in it. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { loadLocaleCatalog } from "../src/i18n/loader";
import { LanguageProvider } from "../src/i18n/provider";
import IntegrationsOverview from "../src/pages/integrations/IntegrationsOverview";

const REASON = "Restoring Codex was interrupted. Run ocx restore to finish it, or connect Codex again.";
let dom: DomHarness;
let testWindow: Window;
let container: HTMLElement;
let root: Root | null = null;
let puts: { url: string; body: unknown }[] = [];
let mounts = 0;
let native: Record<string, unknown>[] = [];

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const card = (id: string) => container.querySelector(`[data-client="${id}"]`)!;
const switchOf = (id: string) => Array.from(card(id).querySelectorAll("button")).find(button => button.className.includes("switch"))!;
const settle = () => act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 30)); });

async function mount(clients: Record<string, unknown>[]): Promise<void> {
  native = clients;
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><IntegrationsOverview apiBase={`http://ocx-recovering-${++mounts}.invalid`} active /></LanguageProvider>);
  });
  await settle();
}

const status = (clientId: string, unifiedState: string, desiredEnabled: boolean, recoveryReason?: string) => ({
  clientId, state: "absent", unifiedState, installed: true, configPath: `/home/me/${clientId}`, desiredEnabled, disableBlocked: null,
  ...(recoveryReason ? { recoveryReason } : {}),
});

beforeEach(() => {
  dom = installDom({ url: "http://localhost/#integrations", navigatorLanguage: "en-US", windowGlobals: ["sessionStorage"], saveGlobals: ["fetch"], createHost: true });
  testWindow = dom.window;
  container = dom.host;
  puts = [];
  const fetchMock = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { enabled: boolean };
      puts.push({ url: new URL(url).pathname, body });
      const clientId = url.split("/").at(-1);
      return json({ ok: true, clientId, changed: true, state: "current", message: "done", desiredEnabled: body.enabled });
    }
    if (url.includes("/api/native-integrations")) return json({ clients: native });
    if (url.includes("/api/startup-health")) return json({ routingInjected: false, status: "native", recommendedCommand: "ocx sync" });
    if (url.includes("/api/claude-code")) return json({ enabled: true, authMode: "auto" });
    if (url.includes("/journal")) return json({ operations: [] });
    if (url.includes("/api/client-integrations")) return json({ clients: [] });
    return json({});
  };
  dom.setFetch(fetchMock as typeof fetch);
});

afterEach(async () => {
  await dom.teardown(root);
  root = null;
});

test("a recovering Codex card says why and its switch connects Codex again", async () => {
  await mount([status("codex", "recovering", false, REASON)]);
  expect(card("codex").textContent).toContain(REASON);
  expect(card("codex").textContent).not.toContain("connect Codex again.ocx sync");
  expect(card("codex").querySelector(".integration-path")).toBeNull();
  expect(switchOf("codex").disabled).toBe(false);
  await act(async () => { switchOf("codex").click(); });
  await settle();
  expect(puts).toEqual([{ url: "/api/native-integrations/codex", body: { enabled: true } }]);
});

test("a recovering card explains itself in the language of the dashboard", async () => {
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "ko-KR" });
  await loadLocaleCatalog("ko");
  await mount([
    { ...status("codex", "recovering", false, REASON), recovery: { code: "codex-restore-unclear", at: "2026-12-28T16:44:09.940Z" } },
    { ...status("claude", "recovering", true, "Writing the Claude Code settings was interrupted."), recovery: { code: "claude-settings" } },
  ]);
  const text = card("codex").textContent!;
  expect(text).toContain("이미 쓰였을 수 있습니다");
  expect(text).toContain("ocx restore");
  expect(text).not.toContain("interrupted");
  expect(card("codex").querySelector(".integration-path")).toBeNull();
  expect(card("claude").textContent).toContain("Claude Code 설정 쓰기가 중단되었습니다");
  expect(card("claude").textContent).not.toContain("interrupted");
});

test.each(["conflict", "recovering", "unavailable"])("a Claude Code card in %s can be switched off", async state => {
  await mount([status("claude", state, true)]);
  expect(switchOf("claude").disabled).toBe(false);
  await act(async () => { switchOf("claude").click(); });
  await settle();
  expect(puts).toEqual([{ url: "/api/native-integrations/claude", body: { enabled: false } }]);
});

test.each(["conflict", "recovering", "unavailable"])("a Grok card in %s stays locked", async state => {
  await mount([status("grok", state, true)]);
  expect(switchOf("grok").disabled).toBe(true);
});
