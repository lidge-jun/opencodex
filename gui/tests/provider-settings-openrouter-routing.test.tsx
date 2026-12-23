import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { MotionGlobalConfig } from "motion/react";
import { configureApiTargets } from "../src/api";
import { standaloneApiTargets } from "../src/api-targets";
import ProviderSettings from "../src/components/provider-workspace/ProviderSettings";
import type { ProviderUpdatePatch } from "../src/components/provider-workspace/types";
import { LanguageProvider } from "../src/i18n/provider";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";
import {
  cheapestPrices,
  draftToRouting,
  formatPerMillion,
  isPanelRouting,
  moveTag,
  routingAsText,
  routingToDraft,
  shouldReorder,
  sortEndpoints,
  type OpenRouterEndpointSummary,
} from "../src/provider-workspace/openrouter-routing";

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

  test("moves, sorts cheapest first, finds the lowest price per column and formats it", () => {
    expect(moveTag(["a", "b", "c"], "c", -1)).toEqual(["a", "c", "b"]);
    expect(moveTag(["a", "b"], "a", -1)).toEqual(["a", "b"]);
    expect(sortEndpoints(ENDPOINTS, "cache").map(e => e.tag)).toEqual(["pearl-research/fp8", "sail-research/fp4", "inference-net/fp8"]);
    expect(sortEndpoints(ENDPOINTS, "output").map(e => e.tag)).toEqual(["sail-research/fp4", "pearl-research/fp8", "inference-net/fp8"]);
    expect(cheapestPrices(ENDPOINTS)).toEqual({ input: 0.04, cache: 0.003, output: 0.1 });
    expect(formatPerMillion(0.007)).toBe("$0.007");
    expect(formatPerMillion(0.0025)).toBe("$0.0025");
    expect(formatPerMillion(0.666)).toBe("$0.666");
    expect(formatPerMillion(1.2)).toBe("$1.2");
    expect(formatPerMillion(undefined)).toBe("—");
  });

  test("a dragged row trades places once its leading edge covers the neighbour's centre", () => {
    const row = { top: 0, bottom: 40 };
    const below = { top: 46, bottom: 86 }; // centre 66
    expect(shouldReorder(row, 25, 1, below)).toBe(false); // bottom edge at 65
    expect(shouldReorder(row, 27, 1, below)).toBe(true); // bottom edge at 67
    const above = { top: -46, bottom: -6 }; // centre -26
    expect(shouldReorder(row, -25, -1, above)).toBe(false); // top edge at -25
    expect(shouldReorder(row, -27, -1, above)).toBe(true);
  });

  test("only the three panel shapes are editable in place", () => {
    expect(isPanelRouting({ order: ["a"] })).toBe(true);
    expect(isPanelRouting({ order: ["a"], allowFallbacks: false })).toBe(true);
    expect(isPanelRouting({ only: ["a"] })).toBe(true);
    expect(isPanelRouting({ order: ["a"], only: ["a", "b"] })).toBe(false);
    expect(isPanelRouting({ only: ["a"], allowFallbacks: false })).toBe(false);
    expect(isPanelRouting({ allowFallbacks: false })).toBe(false);
  });
});

// motion's animation loop reads these as bare globals (as in a browser); without them an animation
// started by one test throws on a later tick and fails whichever test is running then.
const globals = ["document", "window", "navigator", "localStorage", "HTMLElement", "Element", "SVGElement",
  "getComputedStyle", "matchMedia", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"] as const;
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
    localStorage: win.localStorage, HTMLElement: win.HTMLElement, Element: win.Element, SVGElement: win.SVGElement,
    getComputedStyle: win.getComputedStyle.bind(win), matchMedia: win.matchMedia.bind(win),
    requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true })) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  host = document.createElement("div");
  document.body.append(host);
  // Springs settle instantly here: these tests are about what each interaction commits, and
  // happy-dom's Web Animations reject a cancelled animation where browsers stay quiet.
  MotionGlobalConfig.skipAnimations = true;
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
  MotionGlobalConfig.skipAnimations = false;
  globalThis.fetch = originalFetch;
  win.close();
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: previous[key] });
});

function openrouter(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return { name: "openrouter", adapter: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", hasApiKey: true, ...overrides };
}

type Respond = (patch: ProviderUpdatePatch) => Promise<{ ok: boolean; error?: string }>;

async function mount(item: WorkspaceItem, patches: ProviderUpdatePatch[], respond?: Respond): Promise<void> {
  const { createRoot } = await import("react-dom/client");
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <LanguageProvider>
        <ProviderSettings item={item} apiBase="" availableModels={[MODEL]}
          onUpdateProvider={async (_name, patch) => { patches.push(patch); return respond ? respond(patch) : { ok: true }; }} />
      </LanguageProvider>,
    );
  });
}

function panel(): HTMLElement | null {
  return host.querySelector<HTMLElement>(".pwi-openrouter-card");
}

function button(scope: ParentNode, label: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")]
    .find(b => b.textContent?.trim() === label || b.getAttribute("aria-label") === label);
  if (!found) throw new Error(`no button ${label}`);
  return found;
}

async function settle(): Promise<void> {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => { element.click(); });
  await settle();
}

async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  await settle();
}

async function key(target: HTMLElement, name: string): Promise<void> {
  await act(async () => { target.dispatchEvent(new win.KeyboardEvent("keydown", { key: name, bubbles: true }) as unknown as Event); });
  await settle();
}

const rowTags = (card: HTMLElement) =>
  [...card.querySelectorAll<HTMLTableRowElement>(".pwi-openrouter-table tbody tr")].map(row => row.querySelector("code")?.textContent);
const selectedTags = (card: HTMLElement) =>
  [...card.querySelectorAll<HTMLElement>(".pwi-openrouter-order-item code")].map(code => code.textContent);

test("the panel appears only on the canonical OpenRouter destination", async () => {
  await mount(openrouter({ name: "relay", baseUrl: "https://relay.example/v1" }), []);
  expect(panel()).toBeNull();
  await act(async () => { root?.unmount(); });
  root = undefined;
  host.replaceChildren();
  await mount(openrouter(), []);
  expect(panel()).not.toBeNull();
  expect(panel()!.textContent).toContain("No rule yet");
  // The adapter warning belongs next to the save that acts on it, not on the resting card.
  expect(panel()!.textContent).not.toContain("switches this provider's adapter");
});

test("picking a known model lists live prices at once; rows, sorting, order and mode build the saved rule", async () => {
  const patches: ProviderUpdatePatch[] = [];
  await mount(openrouter({ adapter: "openai-responses" }), patches);
  const card = panel()!;

  await click(button(card, "Add rule"));
  const model = card.querySelector<HTMLInputElement>(".pwi-openrouter-editor input.input")!;
  expect(document.activeElement).toBe(model);
  expect(button(card, "Save rule").disabled).toBe(true);
  await type(model, MODEL);

  // No extra click: a model from the list loads its endpoints immediately.
  expect(requests).toContain(`/api/providers/openrouter-endpoints?name=openrouter&model=${encodeURIComponent(MODEL)}`);
  expect(rowTags(card)).toEqual(["sail-research/fp4", "pearl-research/fp8", "inference-net/fp8"]);
  await click([...card.querySelectorAll<HTMLButtonElement>(".pwi-openrouter-sort")].find(b => b.textContent === "Cache read")!);
  expect(rowTags(card)).toEqual(["pearl-research/fp8", "sail-research/fp4", "inference-net/fp8"]);
  const cheapestCache = card.querySelector<HTMLTableCellElement>(".pwi-openrouter-table tbody tr td[data-cheapest][title='Cheapest']");
  expect(cheapestCache?.textContent).toBe("$0.003");
  expect(card.querySelector(".pwi-openrouter-table tbody tr")!.textContent).toContain("No tool calls");

  // The whole row is the hit target; the checkbox still works on its own.
  const sailRow = [...card.querySelectorAll<HTMLTableRowElement>(".pwi-openrouter-table tbody tr")].find(r => r.textContent?.includes("sail-research/fp4"))!;
  await click(sailRow);
  await click(card.querySelector<HTMLInputElement>('input[aria-label="Use pearl-research/fp8"]')!);
  expect(selectedTags(card)).toEqual(["sail-research/fp4", "pearl-research/fp8"]);

  // The grip reorders with the arrow keys and keeps focus on the moved row.
  const pearlGrip = card.querySelector<HTMLButtonElement>('[data-grip="pearl-research/fp8"]')!;
  await key(pearlGrip, "ArrowUp");
  expect(selectedTags(card)).toEqual(["pearl-research/fp8", "sail-research/fp4"]);
  expect(document.activeElement?.getAttribute("data-grip")).toBe("pearl-research/fp8");

  await click(card.querySelector<HTMLInputElement>('input[type="radio"][value="strict"]')!);
  expect(card.textContent).toContain("switches this provider's adapter to openai-chat");
  expect(button(card, "Save rule").disabled).toBe(false);
  await click(button(card, "Save rule"));

  expect(patches).toEqual([{
    modelOpenRouterRouting: { [MODEL]: { order: ["pearl-research/fp8", "sail-research/fp4"], allowFallbacks: false } },
    adapter: "openai-chat",
  }]);
});

test("removing a rule is immediate and can be undone", async () => {
  const patches: ProviderUpdatePatch[] = [];
  const preference = { order: ["sail-research/fp4", "pearl-research/fp8"] };
  await mount(openrouter({
    openRouterRouting: { only: ["deepseek"] },
    modelOpenRouterRouting: { [MODEL]: preference },
  }), patches);
  const card = panel()!;
  expect(card.textContent).toContain("All models (default)");
  expect(card.textContent).toContain("Only deepseek");
  expect(card.textContent).toContain("sail-research/fp4 → pearl-research/fp8, then any provider");

  await click(button(card, `Remove the routing rule for ${MODEL}`));
  expect(patches).toEqual([{ modelOpenRouterRouting: { [MODEL]: null } }]);
  expect(card.textContent).toContain(`Rule removed for ${MODEL}.`);

  await click(button(card, "Undo"));
  expect(patches[1]).toEqual({ modelOpenRouterRouting: { [MODEL]: preference } });
});

test("editing preloads the rule in place; Escape closes it and returns focus", async () => {
  const patches: ProviderUpdatePatch[] = [];
  await mount(openrouter({ modelOpenRouterRouting: { [MODEL]: { only: ["sail-research/fp4"] } } }), patches);
  const card = panel()!;
  const edit = button(card, `Edit the routing rule for ${MODEL}`);
  await click(edit);

  expect(card.querySelector(".pwi-openrouter-editor h4")?.textContent).toBe(`Rule for ${MODEL}`);
  expect(card.querySelector<HTMLInputElement>('input[aria-label="Use sail-research/fp4"]')!.checked).toBe(true);
  expect(card.querySelector<HTMLInputElement>('input[type="radio"][value="only"]')!.checked).toBe(true);

  await key(card.querySelector<HTMLElement>(".pwi-openrouter-editor h4")!, "Escape");
  expect(patches).toEqual([]);
  expect(document.activeElement?.getAttribute("data-or-edit")).toBe(MODEL);

  await click(button(card, `Edit the routing rule for ${MODEL}`));
  await click(button(card, "Save rule"));
  expect(patches).toEqual([{ modelOpenRouterRouting: { [MODEL]: { only: ["sail-research/fp4"] } } }]);
});


test("a rule the panel cannot show without changing it is listed read-only and stays removable", async () => {
  const patches: ProviderUpdatePatch[] = [];
  // Valid config: try Sail first, never leave the allowlist. The panel's modes cannot hold both.
  const preference = { order: ["sail-research/fp4"], only: ["sail-research/fp4", "pearl-research/fp8"] };
  await mount(openrouter({ modelOpenRouterRouting: { [MODEL]: preference } }), patches);
  const card = panel()!;
  expect(card.textContent).toContain("Edit in config.json");
  expect(routingAsText(preference)).toBe('{ "order": [ "sail-research/fp4" ], "only": [ "sail-research/fp4", "pearl-research/fp8" ] }');
  expect(card.textContent).toContain(routingAsText(preference));
  expect(card.querySelector(`[data-or-edit="${MODEL}"]`)).toBeNull();

  await click(button(card, `Remove the routing rule for ${MODEL}`));
  expect(patches).toEqual([{ modelOpenRouterRouting: { [MODEL]: null } }]);
});

test("a failed restore keeps Undo so it can be retried", async () => {
  const patches: ProviderUpdatePatch[] = [];
  const outcomes = [{ ok: true }, { ok: false, error: "config.json is read-only" }, { ok: true }];
  const preference = { only: ["sail-research/fp4"] };
  await mount(openrouter({ modelOpenRouterRouting: { [MODEL]: preference } }), patches, async () => outcomes.shift()!);
  const card = panel()!;

  await click(button(card, `Remove the routing rule for ${MODEL}`));
  await click(button(card, "Undo"));
  expect(card.textContent).toContain("config.json is read-only");
  await click(button(card, "Undo"));
  expect(patches.slice(1)).toEqual([
    { modelOpenRouterRouting: { [MODEL]: preference } },
    { modelOpenRouterRouting: { [MODEL]: preference } },
  ]);
  expect(card.querySelector(".pwi-openrouter-undo")).toBeNull();
});

test("the draft stays as submitted while its save is in flight", async () => {
  const patches: ProviderUpdatePatch[] = [];
  let finish: (ok: boolean) => void = () => {};
  await mount(openrouter(), patches, () => new Promise(resolve => { finish = ok => resolve({ ok }); }));
  const card = panel()!;
  await click(button(card, "Add rule"));
  await type(card.querySelector<HTMLInputElement>(".pwi-openrouter-editor input.input")!, MODEL);
  await click(card.querySelector<HTMLInputElement>('input[aria-label="Use sail-research/fp4"]')!);
  await click(button(card, "Save rule"));
  expect(card.querySelector(".pwi-openrouter-editor")?.getAttribute("aria-busy")).toBe("true");

  // A late edit would be lost when the save closes the editor, so it does not land.
  await click(card.querySelector<HTMLInputElement>('input[aria-label="Use pearl-research/fp8"]')!);
  expect(selectedTags(card)).toEqual(["sail-research/fp4"]);

  await act(async () => { finish(true); });
  await settle();
  expect(patches).toEqual([{ modelOpenRouterRouting: { [MODEL]: { order: ["sail-research/fp4"], allowFallbacks: true } } }]);
  expect(card.querySelector(".pwi-openrouter-editor")).toBeNull();
});

test("a new model retires the previous model's endpoint list, even one still loading", async () => {
  const pending: Array<(response: Response) => void> = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("/api/providers/openrouter-endpoints")) return new Promise<Response>(resolve => { pending.push(resolve); });
    if (url.startsWith("/api/provider-request-pacing")) return Response.json({ enabled: false, queued: 0, nextSlotInMs: 0 });
    if (url === "/api/provider-presets") return Response.json({ providers: [] });
    return Response.json({});
  }) as typeof fetch;
  await mount(openrouter(), []);
  const card = panel()!;
  await click(button(card, "Add rule"));
  const model = card.querySelector<HTMLInputElement>(".pwi-openrouter-editor input.input")!;
  await type(model, MODEL);
  expect(pending).toHaveLength(1);

  await type(model, "acme/custom-model");
  await act(async () => { pending[0]!(Response.json({ model: MODEL, endpoints: ENDPOINTS })); });
  await settle();
  expect(card.querySelector(".pwi-openrouter-table")).toBeNull();
  expect(button(card, "Show providers")).toBeDefined();
});

test("in only-these mode no provider is labelled as tried first", async () => {
  await mount(openrouter(), []);
  const card = panel()!;
  await click(button(card, "Add rule"));
  await type(card.querySelector<HTMLInputElement>(".pwi-openrouter-editor input.input")!, MODEL);
  await click(card.querySelector<HTMLInputElement>('input[aria-label="Use sail-research/fp4"]')!);
  await click(card.querySelector<HTMLInputElement>('input[aria-label="Use pearl-research/fp8"]')!);
  const firstLabel = () => card.querySelector(".pwi-openrouter-order-item .pwi-openrouter-first")?.textContent;
  expect(firstLabel()).toBe("Tried first");
  await click(card.querySelector<HTMLInputElement>('input[type="radio"][value="only"]')!);
  expect(firstLabel()).toBe("");
});

test("the saved mark on the provider-wide rule expires like a model rule's", async () => {
  await mount(openrouter({ openRouterRouting: { only: ["deepseek"] } }), []);
  const card = panel()!;
  await click(button(card, "Edit the routing rule for All models (default)"));
  await click(button(card, "Save rule"));
  const row = () => card.querySelector(".pwi-openrouter-rule");
  expect(row()?.hasAttribute("data-just-saved")).toBe(true);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 2_600)); });
  expect(row()?.hasAttribute("data-just-saved")).toBe(false);
});


test("a new rule cannot take the place of a stored one, for a model or for the default", async () => {
  const patches: ProviderUpdatePatch[] = [];
  // The stored model rule is one the panel shows read-only; replacing it would drop its allowlist.
  await mount(openrouter({
    openRouterRouting: { only: ["deepseek"] },
    modelOpenRouterRouting: { [MODEL]: { order: ["sail-research/fp4"], only: ["sail-research/fp4", "pearl-research/fp8"] } },
  }), patches);
  const card = panel()!;

  await click(button(card, "Add rule"));
  await type(card.querySelector<HTMLInputElement>(".pwi-openrouter-editor input.input")!, MODEL);
  await click(card.querySelector<HTMLInputElement>('input[aria-label="Use pearl-research/fp8"]')!);
  expect(card.textContent).toContain(`${MODEL} already has a rule.`);
  expect(button(card, "Save rule").disabled).toBe(true);

  await click(button(card, "More options"));
  await click(card.querySelector<HTMLInputElement>(".pwi-openrouter-check input[type=checkbox]")!);
  expect(card.textContent).toContain("All models (default) already has a rule.");
  expect(button(card, "Save rule").disabled).toBe(true);
  expect(patches).toEqual([]);
});

test("a replaced editor does not receive the endpoint list its predecessor was loading", async () => {
  const pending: Array<(response: Response) => void> = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("/api/providers/openrouter-endpoints")) return new Promise<Response>(resolve => { pending.push(resolve); });
    if (url.startsWith("/api/provider-request-pacing")) return Response.json({ enabled: false, queued: 0, nextSlotInMs: 0 });
    if (url === "/api/provider-presets") return Response.json({ providers: [] });
    return Response.json({});
  }) as typeof fetch;
  await mount(openrouter({ modelOpenRouterRouting: { [MODEL]: { only: ["sail-research/fp4"] } } }), []);
  const card = panel()!;
  await click(button(card, `Edit the routing rule for ${MODEL}`));
  expect(pending).toHaveLength(1);

  await click(button(card, "Add rule"));
  await act(async () => { pending[0]!(Response.json({ model: MODEL, endpoints: ENDPOINTS })); });
  await settle();
  expect(card.querySelector(".pwi-openrouter-editor h4")?.textContent).toBe("New rule");
  expect(card.querySelector(".pwi-openrouter-table")).toBeNull();
});


