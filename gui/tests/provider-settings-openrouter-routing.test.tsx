import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { configureApiTargets } from "../src/api";
import { standaloneApiTargets } from "../src/api-targets";
import ProviderSettings from "../src/components/provider-workspace/ProviderSettings";
import type { ProviderUpdatePatch } from "../src/components/provider-workspace/types";
import { LanguageProvider } from "../src/i18n/provider";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";
import {
  draftToRouting,
  formatPerMillion,
  moveTag,
  routingToDraft,
  sortEndpoints,
  type OpenRouterEndpointSummary,
} from "../src/provider-workspace/openrouter-routing";
import { chooseOption, selectTrigger } from "./helpers/custom-select";

const MODEL = "deepseek/deepseek-v4.1-flash-1017";
const ENDPOINTS: OpenRouterEndpointSummary[] = [
  { tag: "inference-net/fp8", providerName: "InferenceNet", quantization: "fp8", contextLength: 1_040_000,
    inputPerMillion: 0.08, cacheReadPerMillion: 0.008, outputPerMillion: 0.666, variablePricing: false,
    uptimeLast30m: 100, supportsTools: true, supportsReasoning: true },
  { tag: "sail-research/fp4", providerName: "Sail Research", quantization: "fp4", contextLength: 1_048_576,
    inputPerMillion: 0.04, cacheReadPerMillion: 0.007, outputPerMillion: 0.1, variablePricing: false,
    uptimeLast30m: 99.6, supportsTools: true, supportsReasoning: true },
  { tag: "pearl-research/fp8", providerName: "Pearl Research", quantization: "fp8", contextLength: 1_048_576,
    inputPerMillion: 0.05, cacheReadPerMillion: 0.003, outputPerMillion: 0.3, variablePricing: false,
    supportsTools: false, supportsReasoning: true },
];

describe("OpenRouter routing view model", () => {
  test("each panel mode maps to one exact preference shape and back", () => {
    expect(draftToRouting({ selected: ["a", "b"], mode: "prefer" })).toEqual({ order: ["a", "b"], allowFallbacks: true });
    expect(draftToRouting({ selected: ["a", "b"], mode: "strict" })).toEqual({ order: ["a", "b"], allowFallbacks: false });
    expect(draftToRouting({ selected: ["a", "a", "b"], mode: "only" })).toEqual({ only: ["a", "b"] });
    expect(routingToDraft({ order: ["a"] })).toEqual({ selected: ["a"], mode: "prefer" });
    expect(routingToDraft({ order: ["a"], allowFallbacks: false })).toEqual({ selected: ["a"], mode: "strict" });
    expect(routingToDraft({ only: ["b"] })).toEqual({ selected: ["b"], mode: "only" });
    expect(routingToDraft(undefined)).toEqual({ selected: [], mode: "prefer" });
  });

  test("moves, sorts cheapest first and formats small per-million prices", () => {
    expect(moveTag(["a", "b", "c"], "c", -1)).toEqual(["a", "c", "b"]);
    expect(moveTag(["a", "b"], "a", -1)).toEqual(["a", "b"]);
    expect(sortEndpoints(ENDPOINTS, "cache").map(e => e.tag)).toEqual(["pearl-research/fp8", "sail-research/fp4", "inference-net/fp8"]);
    expect(sortEndpoints(ENDPOINTS, "output").map(e => e.tag)).toEqual(["sail-research/fp4", "pearl-research/fp8", "inference-net/fp8"]);
    expect(formatPerMillion(0.007)).toBe("$0.007");
    expect(formatPerMillion(0.0025)).toBe("$0.0025");
    expect(formatPerMillion(0.666)).toBe("$0.666");
    expect(formatPerMillion(1.2)).toBe("$1.2");
    expect(formatPerMillion(undefined)).toBe("—");
  });
});

const globals = ["document", "window", "navigator", "localStorage", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<string, unknown>;
let win: Window;
let root: Root | undefined;
let host: HTMLElement;
let requests: string[];
const originalFetch = globalThis.fetch;

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)]));
  win = new Window({ url: "http://localhost/#providers" });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  for (const [key, value] of Object.entries({ window: win, document: win.document, navigator: win.navigator,
    localStorage: win.localStorage, HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  host = document.createElement("div");
  document.body.append(host);
  // The packaged dashboard talks to its own proxy same-origin (apiBase ""); pin that target so a
  // target configured by another test file in the same process cannot refuse these requests.
  configureApiTargets(standaloneApiTargets(""));
  requests = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("/api/providers/openrouter-endpoints")) return Response.json({ model: MODEL, endpoints: ENDPOINTS });
    if (url.startsWith("/api/provider-request-pacing")) return Response.json({ enabled: false, queued: 0, nextSlotInMs: 0 });
    if (url === "/api/provider-presets") return Response.json({ providers: [] });
    return Response.json({});
  }) as typeof fetch;
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  globalThis.fetch = originalFetch;
  win.close();
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: previous[key] });
});

function openrouter(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return { name: "openrouter", adapter: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", hasApiKey: true, ...overrides };
}

async function mount(item: WorkspaceItem, patches: ProviderUpdatePatch[]): Promise<void> {
  const { createRoot } = await import("react-dom/client");
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <ProviderSettings item={item} apiBase="" availableModels={[MODEL]}
          onUpdateProvider={async (_name, patch) => { patches.push(patch); return { ok: true }; }} />
      </LanguageProvider>,
    );
  });
}

function panel(): HTMLElement | null {
  return host.querySelector<HTMLElement>(".pwi-openrouter-card");
}

function button(scope: ParentNode, label: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === label || b.getAttribute("aria-label") === label);
  if (!found) throw new Error(`no button ${label}`);
  return found;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => { element.click(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
}

test("the panel appears only on the canonical OpenRouter destination", async () => {
  await mount(openrouter({ name: "relay", baseUrl: "https://relay.example/v1" }), []);
  expect(panel()).toBeNull();
  await act(async () => { root?.unmount(); });
  root = undefined;
  host.replaceChildren();
  await mount(openrouter(), []);
  expect(panel()).not.toBeNull();
  expect(panel()!.textContent).toContain("No rule yet");
});

test("adding a rule lists live prices, keeps the picked order and moves a legacy row onto Chat", async () => {
  const patches: ProviderUpdatePatch[] = [];
  await mount(openrouter({ adapter: "openai-responses" }), patches);
  const card = panel()!;
  expect(card.textContent).toContain("switches this provider's adapter to openai-chat");

  await click(button(card, "Add rule"));
  await type(card.querySelector<HTMLInputElement>(".pwi-openrouter-editor input.input")!, MODEL);
  await click(button(card, "Show providers"));

  expect(requests).toContain(`/api/providers/openrouter-endpoints?name=openrouter&model=${encodeURIComponent(MODEL)}`);
  const rows = [...card.querySelectorAll<HTMLTableRowElement>(".pwi-openrouter-table tbody tr")];
  expect(rows.map(row => row.querySelector("code")?.textContent)).toEqual(["sail-research/fp4", "pearl-research/fp8", "inference-net/fp8"]);
  expect(rows[0]!.textContent).toContain("$0.007");
  expect(rows[1]!.textContent).toContain("No tool calls");

  await click(card.querySelector<HTMLInputElement>('input[aria-label="Use pearl-research/fp8"]')!);
  await click(card.querySelector<HTMLInputElement>('input[aria-label="Use sail-research/fp4"]')!);
  await click(button(card, "Move sail-research/fp4 up"));
  await chooseOption(selectTrigger(card, '[role="combobox"][aria-label="Routing mode"]'), "strict");
  await click(button(card, "Save rule"));

  expect(patches).toEqual([{
    modelOpenRouterRouting: { [MODEL]: { order: ["sail-research/fp4", "pearl-research/fp8"], allowFallbacks: false } },
    adapter: "openai-chat",
  }]);
  expect(card.textContent).toContain("Routing rule saved.");
});

test("saved rules are summarized and can be removed one model at a time", async () => {
  const patches: ProviderUpdatePatch[] = [];
  await mount(openrouter({
    openRouterRouting: { only: ["deepseek"] },
    modelOpenRouterRouting: { [MODEL]: { order: ["sail-research/fp4", "pearl-research/fp8"] } },
  }), patches);
  const card = panel()!;
  expect(card.textContent).toContain("All models (default)");
  expect(card.textContent).toContain("Only deepseek");
  expect(card.textContent).toContain("sail-research/fp4 → pearl-research/fp8, then any provider");
  expect(card.textContent).not.toContain("switches this provider's adapter");

  await click(button(card, `Remove the routing rule for ${MODEL}`));
  expect(patches).toEqual([{ modelOpenRouterRouting: { [MODEL]: null } }]);
});

test("editing an existing rule preloads its model, providers and mode", async () => {
  const patches: ProviderUpdatePatch[] = [];
  await mount(openrouter({ modelOpenRouterRouting: { [MODEL]: { only: ["sail-research/fp4"] } } }), patches);
  const card = panel()!;
  await click(button(card, `Edit the routing rule for ${MODEL}`));

  expect(card.querySelector<HTMLInputElement>(".pwi-openrouter-editor input.input")!.value).toBe(MODEL);
  expect(card.querySelector<HTMLInputElement>('input[aria-label="Use sail-research/fp4"]')!.checked).toBe(true);
  await click(button(card, "Save rule"));
  expect(patches).toEqual([{ modelOpenRouterRouting: { [MODEL]: { only: ["sail-research/fp4"] } } }]);
});
