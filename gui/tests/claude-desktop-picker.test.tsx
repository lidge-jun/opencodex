import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import ClaudeDesktopPicker, { type DesktopPickerStatus } from "../src/components/ClaudeDesktopPicker";
import { LanguageProvider } from "../src/i18n/provider";

let dom: DomHarness;
let container: HTMLElement;
let root: Root | null = null;
let requests: { url: string; init?: RequestInit }[] = [];

const basePicker: DesktopPickerStatus = {
  desired: true,
  supported: true,
  trust: "trusted",
  profile: "applied",
  listenerReady: true,
  effective: true,
  reason: "active",
  models: 4,
  snapshotAt: null,
  lastBootstrapAt: null,
};

function installFetch(response: (request: { url: string; init?: RequestInit }) => { status: number; body: unknown }) {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (url: string, init?: RequestInit) => {
      const request = { url: String(url), init };
      requests.push(request);
      const next = response(request);
      return {
        ok: next.status >= 200 && next.status < 300,
        status: next.status,
        json: async () => next.body,
        text: async () => JSON.stringify(next.body),
      } as unknown as Response;
    },
  });
}

beforeEach(() => {
  requests = [];
  dom = installDom({ navigatorLanguage: "en-US", omit: ["localStorage"], saveGlobals: ["fetch"], createHost: true });
  container = dom.host;
  installFetch(() => ({ status: 200, body: { ok: true, picker: { ...basePicker, desired: false, effective: false, reason: "proxy_unavailable" } } }));
});

afterEach(async () => {
  await dom.teardown(root);
  root = null;
});

async function mount(picker = basePicker) {
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><ClaudeDesktopPicker apiBase="" picker={picker} /></LanguageProvider>);
  });
}

test("renders active state, model count, and the fixed offline note", async () => {
  await mount();
  expect(container.querySelector(".claude-picker-title")?.textContent).toBe("Claude Desktop picker");
  expect(container.querySelector(".claude-picker-state")?.textContent).toContain("Picker is active");
  expect(container.querySelector(".claude-picker-models")?.textContent).toContain("4 models");
  expect(container.querySelector(".claude-picker-offline-note")?.textContent).toContain("Claude Desktop reaches the network through OpenCodex");
  expect(container.querySelector("[role=switch]")?.getAttribute("aria-checked")).toBe("true");
});

test("sends the persisted toggle and renders a reported proxy refusal", async () => {
  let response: { status: number; body: unknown } = {
    status: 503,
    body: { ok: false, code: "picker_proxy_unavailable", picker: { ...basePicker, effective: false, reason: "proxy_unavailable" } },
  };
  installFetch(() => response);
  await mount();
  await act(async () => { (container.querySelector("[role=switch]") as HTMLButtonElement).click(); });

  expect(requests[0]?.url).toBe("/api/claude-desktop/picker");
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ enabled: false, persist: true });
  expect(container.querySelector(".claude-picker-state")?.textContent).toContain("Picker proxy is not running");
  expect(container.querySelector(".notice-err")).toBeNull();
  response = { status: 200, body: { ok: true, picker: { ...basePicker, reason: "trust_pending", hint: "ocx claude desktop picker trust" } } };
  await act(async () => { (container.querySelector("[role=switch]") as HTMLButtonElement).click(); });
  expect(container.querySelector(".claude-picker-state")?.textContent).toContain("Waiting for certificate trust");
  expect(container.querySelector(".claude-picker-state code")?.textContent).toBe("ocx claude desktop picker trust");
});

test("starting interception stays pending and reports the occupied port", async () => {
  let resolve!: (value: Response) => void;
  const response = new Promise<Response>(done => { resolve = done; });
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: (url: string, init?: RequestInit) => {
    requests.push({ url, init }); return response;
  } });
  await mount({ ...basePicker, listenerReady: false, effective: false, reason: "proxy_unavailable" });
  const button = container.querySelector("button.btn") as HTMLButtonElement;
  expect(button.textContent).toBe("Start interception");
  await act(async () => { button.click(); });
  expect(button.disabled).toBe(true);
  expect(button.textContent).toBe("Starting interception…");
  expect(requests[0]).toMatchObject({ url: "/api/claude-intercept/start", init: { method: "POST" } });
  await act(async () => { resolve(Response.json({ ok: false, reason: "port_in_use", port: 10200 }, { status: 409 })); });
  expect(button.disabled).toBe(false);
  expect(container.textContent).toContain("Port 10200 is in use");
});

test("picker failure reports the reason without offering an ineffective main-pair start", async () => {
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><ClaudeDesktopPicker apiBase="" picker={{ ...basePicker, listenerReady: false, effective: false, reason: "proxy_unavailable" }} pickerReason="port_in_use" pickerFailurePort={10300} /></LanguageProvider>);
  });
  expect(container.textContent).toContain("Port 10300 is in use");
  expect(container.textContent).not.toContain("Start interception");
  expect(container.querySelector("[role=status]")).not.toBeNull();
  expect(requests).toHaveLength(0);
});

test("picker bind failure with unknown port uses a complete fallback message", async () => {
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><ClaudeDesktopPicker apiBase="" picker={{ ...basePicker, listenerReady: false }} pickerReason="port_in_use" /></LanguageProvider>);
  });
  expect(container.textContent).toContain("Interception could not start.");
  expect(container.textContent).not.toContain("Port  is in use");
});

test("accepts and renders ca_unverified picker status without failing validation", async () => {
  const unverified = { ...basePicker, effective: false, trust: "untrusted" as const, reason: "ca_unverified" as DesktopPickerStatus["reason"] };
  installFetch(() => ({ status: 200, body: { ok: true, picker: unverified } }));
  await mount();
  await act(async () => { (container.querySelector("[role=switch]") as HTMLButtonElement).click(); });
  expect(container.querySelector(".notice-err")?.textContent ?? null).toBeNull();
  expect(container.querySelector(".claude-picker-state-ca_unverified")?.textContent).toContain("Picker certificate could not be verified");
});
