import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { resolve } from "node:path";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { en } from "../src/i18n/en";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import Usage from "../src/pages/Usage";
import { tokenTotalOrUnknown, dayDetail } from "../src/components/v2-usage/usage-model";
import { chooseOption, selectTrigger } from "./helpers/custom-select";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"] as const;
const originalFetch = globalThis.fetch;
let previousGlobals: Record<(typeof globals)[number], PropertyDescriptor | undefined>;
let testWindow: Window;
let root: Root | undefined;
let container: HTMLElement;
let apiBase: string;
let sequence = 0;
type RequestGate = { url: string; resolve: (response: Response) => void };
let requests: RequestGate[];

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])) as typeof previousGlobals;
  clearClientResourceStoresForTests();
  testWindow = new Window({ url: "http://localhost/" });
  testWindow.localStorage.setItem("ocx-lang", "en");
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
    ResizeObserver: { configurable: true, value: testWindow.ResizeObserver },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  // The page also has a held memory cache: each test gets a distinct report identity.
  apiBase = `http://usage-custom-${++sequence}`;
  requests = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/usage/source-facets")) return Promise.resolve(new Response(null, { status: 503 }));
    if (url.includes("/api/usage/devices")) return Promise.resolve(Response.json({ devices: [] }));
    return new Promise<Response>(resolve => { requests.push({ url, resolve }); });
  }) as typeof fetch;
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined;
  globalThis.fetch = originalFetch;
  clearClientResourceStoresForTests();
  testWindow.close();
  for (const key of globals) {
    const descriptor = previousGlobals[key];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function mount(connected = false) {
  const previousRequests = requests.length;
  container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><Usage apiBase={apiBase} connected={connected} topology={connected ? "hub" : "home"} apiKeyId={connected ? "machine/key + one" : undefined} /></LanguageProvider>);
  });
  expect(requests).toHaveLength(previousRequests + 1);
}

function report(gate: RequestGate, marker: string, date = "2020-09-15") {
  const query = new URL(gate.url).searchParams;
  const custom = query.has("since");
  return {
    range: query.get("range"), surface: query.get("surface"),
    sourceFilter: { client: query.get("client"), device: query.get("device") === "key" ? { kind: "key", id: query.get("apiKeyId") } : { kind: query.get("device") } },
    legacyUnclassifiedRequests: 0,
    since: custom ? Number(query.get("since")) : null,
    ...(custom ? { customWindow: true, until: Number(query.get("until")) } : {}),
    generatedAt: Date.now(),
    summary: {
      requests: 1, measuredRequests: 1, reportedRequests: 1, unreportedRequests: 0,
      unsupportedRequests: 0, estimatedRequests: 0, inputTokens: 10, outputTokens: 20,
      cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 30, coverageRatio: 1,
    },
    days: [{ date, requests: 1, measuredRequests: 1, reportedRequests: 1, totalTokens: 30, models: [] }],
    models: [{ model: marker, provider: "openai", requests: 1, measuredRequests: 1, reportedRequests: 1,
      estimatedRequests: 0, totalTokens: 30, inputTokens: 10, outputTokens: 20, shareRatio: 1 }],
    providers: [], historyTruncated: false, truncatedPrefixBytes: 0, entriesTruncated: false, entriesDropped: 0,
  };
}

test("classifier selector follows transport rather than topology and clears stage on relay transition", async () => {
  await mount();
  const selector = '[role="combobox"][aria-label="Classifier stage"]';
  expect(container.querySelector(selector)).not.toBeNull();
  const render = async (transport: "direct" | "relay", topology: "hub" | "link") => {
    await act(async () => { root!.render(<LanguageProvider><Usage apiBase={apiBase} connected topology={topology} apiKeyId="machine" transport={transport} /></LanguageProvider>); });
  };
  await render("direct", "hub");
  expect(container.querySelector(selector)).not.toBeNull();
  await chooseOption(selectTrigger(container, selector), "stage1");
  expect(new URL(requests[requests.length - 1]!.url).searchParams.get("classifierStage")).toBe("stage1");
  await render("relay", "hub");
  expect(container.querySelector(selector)).toBeNull();
  expect(new URL(requests[requests.length - 1]!.url).searchParams.has("classifierStage")).toBe(false);
  await render("relay", "link");
  expect(container.querySelector(selector)).toBeNull();
  await render("direct", "hub");
  expect(container.querySelector(selector)).not.toBeNull();
  expect(new URL(requests[requests.length - 1]!.url).searchParams.has("classifierStage")).toBe(false);
});

test("classifier stage selection requests the seven-day report and rejects a stale stage", async () => {
  await mount();
  await respond(0, "ordinary-model");
  const sevenDays = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.getAttribute("aria-label") === "7d")!;
  await act(async () => { sevenDays.click(); });
  const select = selectTrigger(container, '[role="combobox"][aria-label="Classifier stage"]');
  await chooseOption(select, "stage1");
  const latest = requests[requests.length - 1]!;
  expect(new URL(latest.url).searchParams.get("range")).toBe("7d");
  expect(new URL(latest.url).searchParams.get("classifierStage")).toBe("stage1");
  const stale = report(latest, "stale-model");
  await act(async () => { latest.resolve(Response.json({ ...stale, filter: { classifierStage: "stage2" } })); });
  expect(container.textContent).not.toContain("stale-model");
});

test("zero token totals require a measured request across summary and row consumers", () => {
  const row = { requests: 1, totalTokens: 0, measuredRequests: 0 };
  expect(tokenTotalOrUnknown(row)).toBeUndefined();
  expect(tokenTotalOrUnknown({ ...row, measuredRequests: 1 })).toBe(0);
  expect(tokenTotalOrUnknown({ requests: 1, totalTokens: 12 })).toBe(12);
  expect(tokenTotalOrUnknown({ requests: 1, totalTokens: 0 })).toBeUndefined();
  expect(dayDetail({ ...row, date: "2020-09-15" }, "en", (key, vars) => `${key} ${vars?.tokens}`)).toContain("usageV2.dayModelUnavailable");
});

test("unfiltered legacy cache total remains visible without coverage", async () => {
  await mount();
  const data = report(requests[0], "legacy-cache");
  await act(async () => { requests[0].resolve(Response.json({ ...data, summary: { ...data.summary, cacheReadInputTokens: 600 } })); });
  const fact = [...container.querySelectorAll(".usage-fact")].find(item => item.textContent?.includes("Cache reads"));
  expect(fact?.textContent).toContain("600");
  expect(fact?.textContent).not.toContain(" / 1 requests");
});

test("classifier cache reads with incomplete observed coverage are unavailable", async () => {
  await mount();
  const select = selectTrigger(container, '[role="combobox"][aria-label="Classifier stage"]');
  await chooseOption(select, "all");
  const gate = requests[requests.length - 1]!;
  const data = report(gate, "cache-model");
  await act(async () => { gate.resolve(Response.json({ ...data, filter: { classifierStage: "all" }, summary: { ...data.summary, requests: 2, cacheReadInputTokens: 800, cacheObservedRequests: 1, nonReadInputRequests: 1 } })); });
  const fact = [...container.querySelectorAll(".usage-fact")].find(item => item.textContent?.includes("Cache reads"));
  expect(fact?.textContent).toContain("—");
  expect(fact?.textContent).toContain("1 / 2 requests");
  expect(fact?.textContent).not.toContain("800");
});

test("classifier cache reads require complete retry coverage and preserve measured zero", async () => {
  await mount();
  const select = selectTrigger(container, '[role="combobox"][aria-label="Classifier stage"]');
  await chooseOption(select, "stage1");
  const gate = requests[requests.length - 1]!;
  const data = report(gate, "retry-model");
  await act(async () => { gate.resolve(Response.json({ ...data, filter: { classifierStage: "stage1" }, summary: { ...data.summary, cacheReadInputTokens: 80, cacheObservedRequests: 1, nonReadInputRequests: 0 } })); });
  const fact = () => [...container.querySelectorAll(".usage-fact")].find(item => item.textContent?.includes("Cache reads"))?.textContent;
  expect(fact()).toContain("—");
  expect(fact()).toContain("0 / 1 requests");
  expect(fact()).not.toContain("80");
  await chooseOption(select, "stage2");
  const next = requests[requests.length - 1]!;
  await act(async () => { next.resolve(Response.json({ ...report(next, "zero-model"), filter: { classifierStage: "stage2" }, summary: { ...data.summary, cacheReadInputTokens: 0, cacheObservedRequests: 1, nonReadInputRequests: 1 } })); });
  expect(fact()).toContain("0 (1 / 1 requests)");
});

test("classifier totals hide incomplete input output breakdown and retain measured zero", async () => {
  await mount();
  const select = selectTrigger(container, '[role="combobox"][aria-label="Classifier stage"]');
  await chooseOption(select, "stage1");
  const gate = requests[requests.length - 1]!;
  const data = report(gate, "classifier-model");
  await act(async () => { gate.resolve(Response.json({ ...data, filter: { classifierStage: "stage1" }, summary: { ...data.summary, inputTokens: 0, outputTokens: 0, breakdownRequests: 0 } })); });
  expect(container.textContent).not.toContain("In 0 · Out 0");
  expect(container.textContent).toContain("0 / 1 requests");
  await chooseOption(select, "stage2");
  const next = requests[requests.length - 1]!;
  await act(async () => { next.resolve(Response.json({ ...report(next, "zero-model"), filter: { classifierStage: "stage2" }, summary: { ...data.summary, inputTokens: 0, outputTokens: 0, breakdownRequests: 1 } })); });
  expect(container.textContent).toContain("In 0 · Out 0");
});

test("unknown classifier metrics do not appear as measured zero", async () => {
  await mount();
  const data = report(requests[0], "model");
  await act(async () => { requests[0].resolve(Response.json({ ...data, summary: { ...data.summary, nonReadInputTokens: 0, nonReadInputRequests: 0, cacheObservedRequests: 0, durationMs: 0, durationSamples: 0 } })); });
  const facts = [...container.querySelectorAll(".usage-fact")];
  expect(facts.find(fact => fact.textContent?.includes("Non-read input"))?.textContent).toContain("—");
  expect(facts.find(fact => fact.textContent?.includes("Average duration"))?.textContent).toContain("—");
  expect(facts.find(fact => fact.textContent?.includes("Cache reads"))?.textContent).toContain("—");
});

test("classifier report displays non-read input and latency with sample coverage", async () => {
  await mount();
  const data = report(requests[0], "model");
  await act(async () => { requests[0].resolve(Response.json({ ...data, summary: { ...data.summary, nonReadInputTokens: 200, nonReadInputRequests: 1, durationMs: 1200, durationSamples: 1 } })); });
  expect(container.textContent).toContain("Non-read input");
  expect(container.textContent).toContain("200");
  expect(container.textContent).toContain("1,200 ms");
  expect(container.textContent).toContain("1 / 1");
});

test("Usage model table renders cache breakdown and marks unavailable telemetry", async () => {
  await mount();
  const data = report(requests[0], "cache-model");
  data.models = [
    {
      ...data.models[0]!,
      model: "cache-model",
      totalTokens: 1_120,
      inputTokens: 1_000,
      outputTokens: 120,
      cachedInputTokens: 600,
      cacheReadInputTokens: 600,
      cacheCreationInputTokens: 100,
      cacheHitRate: 0.6,
      cacheObservedInputTokens: 1_000,
    },
    {
      ...data.models[0]!,
      model: "partial-cache-model",
      totalTokens: 1_000,
      inputTokens: 1_000,
      outputTokens: 0,
      cachedInputTokens: 450,
      cacheReadInputTokens: 450,
      cacheCreationInputTokens: 0,
      cacheHitRate: 0.9,
      cacheObservedInputTokens: 500,
    },
    {
      ...data.models[0]!,
      model: "unknown-cache-model",
      totalTokens: 110,
      inputTokens: 100,
      outputTokens: 10,
    },
  ];
  await act(async () => { requests[0]!.resolve(Response.json(data)); });

  const table = container.querySelector<HTMLElement>("#usage-section-models table");
  expect(table).not.toBeNull();
  // Header labels come from the catalog the page renders, so a copy change stays a
  // one-place edit and this case keeps asserting the column ORDER it cares about --
  // identity, the three comparison figures, then the per-request detail with the cache column
  // last. Seven columns fit a 1500px window; each secondary figure is a second line in its cell.
  expect([...table!.querySelectorAll("thead th")].map(cell => cell.textContent?.trim())).toEqual([
    en["logs.col.model"], en["usage.col.tokens"], en["usage.col.apiListPrice"], en["usage.col.requests"],
    "Input / output", en["usage.col.tokPerSec"], en["usage.col.cacheHitRate"],
  ]);
  const rows = table!.querySelectorAll("tbody tr");
  expect(rows).toHaveLength(3);
  const cell = (row: Element, index: number) => row.querySelectorAll("td")[index]!;
  // The hit-rate cell carries the rate, the read/write detail and, when coverage is partial or
  // absent, the same sentence twice over: a `title` for a pointer and an `sr-only` span for everyone else.
  const hitRateCell = (row: Element) => cell(row, 6);
  const hitRate = (row: Element) => hitRateCell(row).querySelector(".usage-hit-rate")?.textContent?.trim();
  const cacheDetail = (row: Element) => hitRateCell(row).querySelector(".usage-cell-sub")?.textContent?.trim();
  const coverageNote = (row: Element) => hitRateCell(row).querySelector(".sr-only")?.textContent ?? null;
  expect(cell(rows[0]!, 4).textContent?.trim()).toBe("1000 / 120");
  expect(cacheDetail(rows[0]!)).toBe("read 600 · write 100");
  expect(hitRate(rows[0]!)).toBe("60%");
  // A row whose cache detail covers its whole input needs no coverage caveat.
  expect(hitRateCell(rows[0]!).getAttribute("title")).toBeNull();
  expect(coverageNote(rows[0]!)).toBeNull();
  // Half this row's input never reported cache detail. The rate is still an average over the
  // half that did, so it is reported with its coverage rather than withheld.
  const partialNote = en["usage.cacheHitRate.partial"].replace("{measured}", "500").replace("{total}", "1000");
  expect(cacheDetail(rows[1]!)).toBe("read 450 · write 0");
  expect(hitRate(rows[1]!)).toBe("90%");
  expect(hitRateCell(rows[1]!).getAttribute("title")).toBe(partialNote);
  expect(coverageNote(rows[1]!)).toBe(partialNote);
  // Nothing in this row reported cache detail at all, which is the one case with no basis.
  expect(cacheDetail(rows[2]!)).toBe("read — · write —");
  expect(hitRate(rows[2]!)).toBe("—");
  expect(hitRateCell(rows[2]!).getAttribute("title")).toBe(en["usage.cacheHitRate.unmeasured"]);
  expect(coverageNote(rows[2]!)).toBe(en["usage.cacheHitRate.unmeasured"]);
});

async function respond(index: number, marker: string, date?: string) {
  await act(async () => { requests[index].resolve(Response.json(report(requests[index], marker, date))); });
}

test("a connected read failure after remount does not resurrect a prior report", async () => {
  await mount(true);
  await respond(0, "last-readable-marker");
  await act(async () => { root!.unmount(); });
  root = undefined;
  clearClientResourceStoresForTests();

  await mount(true);
  await act(async () => {
    requests[1]!.resolve(Response.json({ error: "read_failed" }, { status: 500 }));
  });

  expect(container.textContent).not.toContain("last-readable-marker");
  expect(container.textContent).toContain(en["usage.loadError"]);
  expect(container.textContent).not.toContain(en["usage.hubOffline"]);
});

test("incomplete usage notice is shown after a fresh report with no readable rows", async () => {
  await mount();
  const partial = { ...report(requests[0], "readable-model"), usageIncomplete: true, usageIncompleteReason: "oversized_rows" };
  await act(async () => { requests[0].resolve(Response.json(partial)); });
  expect(container.textContent).toContain("Some usage records could not be included");
  expect(container.textContent).toContain("readable-model");
  expect(sessionEntries()).toHaveLength(0);
  await act(async () => { root!.unmount(); });
  root = undefined;
  clearClientResourceStoresForTests();
  await mount();
  expect(container.textContent).toContain("Loading usage data");
  await act(async () => { requests[1].resolve(Response.json({ ...partial,
    summary: { ...partial.summary, requests: 0, totalTokens: 0 }, days: [], models: [],
  })); });
  expect(container.textContent).toContain("Some usage records could not be included");
  expect(container.textContent).not.toContain("readable-model");
});

const toggle = () => container.querySelector<HTMLButtonElement>(".usage-range-toggle")!;
const form = () => container.querySelector<HTMLFormElement>('form[aria-label="Custom date range"]')!;
const startInput = () => form().querySelectorAll<HTMLInputElement>('input[type="datetime-local"]')[0];
const endInput = () => form().querySelectorAll<HTMLInputElement>('input[type="datetime-local"]')[1];
// The applied interval lives beside the trigger rather than inside the panel: collapsing the
// controls must not hide which window the totals cover.
const interval = () => container.querySelector('.usage-range-bar [role="status"]')?.textContent;
const error = () => form().querySelector('[role="alert"]')?.textContent;
const preset = (name: string) => container.querySelector<HTMLButtonElement>(`button.usage-segmented-btn[aria-label="${name}"]`)!;

async function click(button: HTMLButtonElement) {
  expect(button).toBeTruthy();
  await act(async () => { button.click(); });
}

// The date fields are behind a closed-by-default disclosure, so every draft starts by opening it.
async function openRange() {
  if (toggle().getAttribute("aria-expanded") !== "true") await click(toggle());
}

async function enter(start: string, end: string) {
  await openRange();
  await act(async () => {
    for (const [input, value] of [[startInput(), start], [endInput(), end]] as const) {
      Object.getOwnPropertyDescriptor(testWindow.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new testWindow.Event("input", { bubbles: true }));
      input.dispatchEvent(new testWindow.Event("change", { bubbles: true }));
    }
  });
}

const apply = () => click(form().querySelector<HTMLButtonElement>('button[type="submit"]')!);
const clear = () => click(form().querySelector<HTMLButtonElement>('button[type="button"]')!);
const since = new Date(2020, 8, 15, 10, 20, 0, 0).getTime();
const until = new Date(2020, 8, 15, 10, 21, 59, 999).getTime();
const boundsQuery = `since=${since}&until=${until}`;

function sessionEntries() {
  return Array.from({ length: sessionStorage.length }, (_, index) => {
    const key = sessionStorage.key(index)!;
    return [key, sessionStorage.getItem(key)];
  });
}

for (const connected of [false, true]) {
  test.each([
    ["older daemon", { customWindow: undefined, until: undefined }],
    ["missing mode", { customWindow: undefined }],
    ["preset mode", { customWindow: false }],
    ["nonboolean mode", { customWindow: "true" }],
    ["missing since", { since: undefined }],
    ["missing until", { until: undefined }],
    ["wrong since", { since: since + 1 }],
    ["wrong until", { until: until + 1 }],
    ["string bounds", { since: String(since), until: String(until) }],
  ])(`rejects custom %s receipts without displaying totals (connected=${connected})`, async (_name, receipt) => {
    await mount(connected);
    await respond(0, "held-preset-marker");
    const held = sessionEntries();
    await enter("2020-09-15T10:20", "2020-09-15T10:21");
    await apply();
    await act(async () => {
      requests[1].resolve(Response.json({ ...report(requests[1], "mismatched-report-marker"), ...receipt }));
    });
    expect(container.textContent).toContain("Could not load usage data.");
    expect(container.textContent).toContain("The proxy returned an unexpected response.");
    expect(container.textContent).not.toContain("mismatched-report-marker");
    expect(container.textContent).not.toContain("held-preset-marker");
    expect(container.querySelector(".stat-value")).toBeNull();
    expect(sessionEntries()).toEqual(held);
    const retry = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Retry")!;
    await click(retry);
    await respond(2, "exact-retry-marker");
    expect(container.textContent).toContain("exact-retry-marker");
    expect(container.textContent).not.toContain("Could not load usage data.");
  });
}

test("America/Santiago midnight DST retains final-day activity and tooltip", async () => {
  if (process.env.OCX_USAGE_SANTIAGO_CHILD !== "1") {
    // Restoring an absent TZ can change Bun's effective timezone on Windows.
    // Start the DST case in its timezone without mutating this suite's clock.
    const timezone = { present: Object.hasOwn(process.env, "TZ"), value: process.env.TZ };
    const localTime = new Date(2020, 8, 15, 10, 20).getTime();
    const child = Bun.spawnSync([
      process.execPath, "test", import.meta.path,
      "-t", "^America/Santiago midnight DST retains final-day activity and tooltip$",
      "--timeout", "10000",
    ], {
      cwd: resolve(import.meta.dir, ".."),
      env: { ...process.env, TZ: "America/Santiago", OCX_USAGE_SANTIAGO_CHILD: "1" },
      stdout: "pipe", stderr: "pipe", timeout: 12000, killSignal: "SIGKILL",
    });
    const diagnostics = `${child.stdout.toString()}\n${child.stderr.toString()}`;
    expect(child.exitedDueToTimeout, diagnostics).not.toBe(true);
    expect(child.signalCode, diagnostics).toBeUndefined();
    expect(child.exitCode, diagnostics).toBe(0);
    expect(child.stdout.toString().split(/\r?\n/), diagnostics).toContain("OCX_SANTIAGO_CASE_COMPLETED");
    expect({ present: Object.hasOwn(process.env, "TZ"), value: process.env.TZ }).toEqual(timezone);
    expect(new Date(2020, 8, 15, 10, 20).getTime()).toBe(localTime);
    return;
  }
  expect(process.env.TZ).toBe("America/Santiago");
  expect(new Date(2026, 8, 6, 0).getHours()).toBe(1);
  await mount();
  await respond(0, "preset-marker");
  await enter("2026-09-05T00:00", "2026-09-07T23:59");
  await apply();
  const gate = requests.at(-1)!;
  const data = report(gate, "santiago-marker", "2026-09-07");
  data.days = ["2026-09-05", "2026-09-06", "2026-09-07"].map(date => ({
    date, requests: date === "2026-09-07" ? 7 : 0, measuredRequests: 0, reportedRequests: 0,
    totalTokens: date === "2026-09-07" ? 700 : 0, models: [],
  }));
  await act(async () => gate.resolve(Response.json(data)));
  const active = container.querySelector<HTMLElement>('.heatmap-grid .heatmap-cell:not(.heatmap-cell-0)');
  expect(active).not.toBeNull();
  await act(async () => active!.dispatchEvent(new testWindow.PointerEvent("pointerover", { bubbles: true })));
  expect(document.querySelector(".heatmap-tip-date")?.textContent).toBe("Sep 7, 2026");
  expect(document.querySelector(".heatmap-tip")?.textContent).toContain("700");
  if (process.env.OCX_USAGE_SANTIAGO_CHILD === "1") console.log("OCX_SANTIAGO_CASE_COMPLETED");
}, process.env.OCX_USAGE_SANTIAGO_CHILD === "1" ? 10000 : 15000);

test("Apply submits inclusive bounds once; Clear refetches the preset without session cache entries", async () => {
  await mount();
  expect(requests[0].url).toBe(`${apiBase}/api/usage?client=all&device=all&range=30d&surface=all`);
  await respond(0, "preset-report-marker");
  const held = sessionEntries();
  expect(held).toHaveLength(0);
  await enter("2020-09-15T10:20", "2020-09-15T10:21");
  expect(requests).toHaveLength(1);
  expect(container.textContent).toContain("preset-report-marker");
  await apply();
  expect(requests).toHaveLength(2);
  expect(requests[1].url).toBe(`${apiBase}/api/usage?client=all&device=all&range=30d&surface=all&${boundsQuery}`);
  for (const name of ["Available history", "30d", "7d"]) expect(preset(name).getAttribute("aria-pressed")).toBe("false");
  expect(container.textContent).not.toContain("preset-report-marker");
  expect(container.textContent).toContain("Loading usage data");
  expect(interval()).toContain("both inclusive");
  expect(interval()).toContain(".999");
  const appliedInterval = interval();
  await respond(1, "custom-report-marker");
  expect(container.textContent).toContain("custom-report-marker");
  expect(sessionEntries()).toEqual(held);
  // Drain resource eviction so Clear must fetch a fresh preset.
  await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)); });
  // A one-day historical window must not produce a year grid anchored to today's date.
  expect(container.querySelectorAll(".heatmap-grid .heatmap-cell")).toHaveLength(7);
  const activeCell = container.querySelector(".heatmap-grid .heatmap-cell-1")!;
  await act(async () => { activeCell.dispatchEvent(new testWindow.PointerEvent("pointerover", { bubbles: true })); });
  expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("Sep 15, 2020");
  await enter("2020-09-16T10:20", "2020-09-16T10:21");
  expect(interval()).toBe(appliedInterval);
  expect(requests).toHaveLength(2);
  await clear();
  expect(startInput().value).toBe("");
  expect(endInput().value).toBe("");
  expect(interval()).toBeUndefined();
  expect(preset("30d").getAttribute("aria-pressed")).toBe("true");
  expect(container.textContent).toContain("Loading usage data");
  expect(container.textContent).not.toContain("custom-report-marker");
  expect(requests.at(-1)!.url).toBe(`${apiBase}/api/usage?client=all&device=all&range=30d&surface=all`);
  await act(async () => { root!.unmount(); });
  root = undefined;
  container.remove();
  clearClientResourceStoresForTests();
  await mount();
  expect(container.textContent).toContain("Loading usage data");
  await enter("2020-09-15T10:20", "2020-09-15T10:21");
  await apply();
  // Reopening that exact custom window must not resurrect a module/session-held report.
  expect(container.textContent).not.toContain("custom-report-marker");
  expect(container.textContent).not.toContain("preset-report-marker");
  expect(container.textContent).toContain("Loading usage data");
  expect(requests.at(-1)!.url).toBe(`${apiBase}/api/usage?client=all&device=all&range=30d&surface=all&${boundsQuery}`);
});

test("missing, partial, invalid and reversed drafts make no request or applied-state change", async () => {
  await mount();
  await respond(0, "held-valid-report");
  for (const [start, end, expected] of [
    ["", "", "Enter both"],
    ["2020-09-15T10:20", "", "Enter both"],
    ["", "2020-09-15T10:20", "Enter both"],
    ["1969-01-01T12:00", "2020-09-15T10:20", "Enter valid"],
    ["2020-09-16T10:20", "2020-09-15T10:20", "The end must"],
  ]) {
    await enter(start, end);
    await apply();
    expect(error()).toContain(expected);
    expect(startInput().getAttribute("aria-invalid")).toBe("true");
    expect(requests).toHaveLength(1);
    expect(container.textContent).toContain("held-valid-report");
    expect(interval()).toBeUndefined();
  }
  await enter("2020-09-15T10:20", "2020-09-15T10:21");
  await apply();
  await respond(1, "applied-valid-report");
  const previousInterval = interval();
  await enter("2020-09-16T10:20", "2020-09-15T10:20");
  await apply();
  expect(requests).toHaveLength(2);
  expect(interval()).toBe(previousInterval);
  expect(container.textContent).toContain("applied-valid-report");
  await clear();
  expect(error()).toBeUndefined();
});

test("new bounds never show a held report or a superseded request that settles late", async () => {
  await mount();
  await respond(0, "preset-stale-marker");
  await enter("2020-09-15T10:20", "2020-09-15T10:21");
  await apply();
  await respond(1, "first-custom-marker");
  // Change only until, then only since: each bound independently owns a new request.
  await enter("2020-09-15T10:20", "2020-09-15T10:22");
  await apply();
  expect(requests[2].url).toBe(`${apiBase}/api/usage?client=all&device=all&range=30d&surface=all&since=${since}&until=${until + 60_000}`);
  expect(container.textContent).not.toContain("first-custom-marker");
  await enter("2020-09-15T10:21", "2020-09-15T10:22");
  await apply();
  expect(requests[3].url).toBe(`${apiBase}/api/usage?client=all&device=all&range=30d&surface=all&since=${since + 60_000}&until=${until + 60_000}`);
  await respond(2, "late-superseded-marker");
  expect(container.textContent).not.toContain("late-superseded-marker");
  expect(container.textContent).not.toContain("preset-stale-marker");
  expect(container.textContent).toContain("Loading usage data");
  await respond(3, "latest-custom-marker");
  expect(container.textContent).toContain("latest-custom-marker");
  expect(sessionEntries()).toHaveLength(0);
});

test("Apply preserves machine key, surface and hub scope; choosing a preset clears custom", async () => {
  await mount(true);
  await respond(0, "machine-report");
  await click(container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!);
  await click([...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(button => button.textContent?.includes("Grok"))!);
  await respond(1, "machine-grok-report");
  await enter("2020-09-15T10:20", "2020-09-15T10:21");
  await apply();
  expect(requests[2].url).toBe(`${apiBase}/api/usage?client=grok&device=key&apiKeyId=machine%2Fkey+%2B+one&range=30d&surface=all&${boundsQuery}`);
  await respond(2, "machine-custom-report");
  const hub = [...container.querySelectorAll<HTMLButtonElement>(".usage-scope-control button")].find(button => button.textContent === "Hub-wide")!;
  await click(hub);
  expect(requests[3].url).toBe(`${apiBase}/api/usage?client=grok&device=all&range=30d&surface=all&${boundsQuery}`);
  await respond(3, "hub-custom-report");
  await enter("2020-09-15T10:20", "2020-09-15T10:22");
  await apply();
  expect(requests[4].url).toBe(`${apiBase}/api/usage?client=grok&device=all&range=30d&surface=all&since=${since}&until=${until + 60_000}`);
  await respond(4, "hub-new-custom-report");
  await click(preset("7d"));
  expect(requests.at(-1)!.url).toBe(`${apiBase}/api/usage?client=grok&device=all&range=7d&surface=all`);
  expect(interval()).toBeUndefined();
  expect(startInput().value).toBe("");
  expect(endInput().value).toBe("");
  expect(preset("7d").getAttribute("aria-pressed")).toBe("true");
  expect(hub.getAttribute("aria-pressed")).toBe("true");
});

test("each preset clears custom, including the retained preset; 7d never replaces custom days with this week", async () => {
  await mount();
  await respond(0, "preset-marker");
  for (const [index, name] of ["30d", "Available history", "7d"].entries()) {
    await enter("2020-09-15T10:20", `2020-09-15T10:${21 + index}`);
    const previousRequests = requests.length;
    await apply();
    expect(requests).toHaveLength(previousRequests + 1);
    await respond(requests.length - 1, "custom-marker");
    await click(preset(name));
    expect(preset(name).getAttribute("aria-pressed")).toBe("true");
    expect(interval()).toBeUndefined();
    expect(startInput().value).toBe("");
    expect(endInput().value).toBe("");
  }
  await enter("2020-09-15T10:20", "2020-09-15T10:21");
  await apply();
  expect(requests.at(-1)!.url).toBe(`${apiBase}/api/usage?client=all&device=all&range=7d&surface=all&${boundsQuery}`);
  await respond(requests.length - 1, "custom-from-7d-marker");
  expect(container.querySelector(".daybars")).toBeNull();
  expect(container.querySelectorAll(".heatmap-grid .heatmap-cell")).toHaveLength(7);
  expect(preset("7d").getAttribute("aria-pressed")).toBe("false");
});

test("the range panel is closed until asked for, and collapsing it keeps the applied interval readable", async () => {
  await mount();
  await respond(0, "preset-report-marker");
  // Closed is the default: a page that opens on a report should not also open on two empty
  // date fields, and the collapsed panel must leave no tab stops behind.
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(toggle().textContent).toContain("Custom date range");
  expect(container.querySelector('form[aria-label="Custom date range"]')).toBeNull();
  expect(container.querySelectorAll('input[type="datetime-local"]')).toHaveLength(0);
  expect(toggle().className).not.toContain("is-active");
  // Naming a panel that is not in the document would leave a dangling IDREF.
  expect(toggle().hasAttribute("aria-controls")).toBe(false);

  await click(toggle());
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(toggle().getAttribute("aria-controls")).toBe(form().id);
  expect(container.querySelectorAll('input[type="datetime-local"]')).toHaveLength(2);
  expect(requests).toHaveLength(1);

  await enter("2020-09-15T10:20", "2020-09-15T10:21");
  await apply();
  expect(requests[1].url).toBe(`${apiBase}/api/usage?client=all&device=all&range=30d&surface=all&${boundsQuery}`);
  await respond(1, "custom-report-marker");
  const applied = interval();
  expect(applied).toContain("both inclusive");

  // Collapsing hides the controls, never the state: the interval line and the marked trigger
  // still say which window produced the numbers below.
  await click(toggle());
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(container.querySelectorAll('input[type="datetime-local"]')).toHaveLength(0);
  expect(interval()).toBe(applied);
  expect(toggle().className).toContain("is-active");
  expect(container.textContent).toContain("custom-report-marker");
  expect(requests).toHaveLength(2);

  // Reopening restores the draft that produced the applied window rather than empty fields.
  await click(toggle());
  expect(startInput().value).toBe("2020-09-15T10:20");
  expect(endInput().value).toBe("2020-09-15T10:21");
  await clear();
  expect(interval()).toBeUndefined();
  expect(toggle().className).not.toContain("is-active");
  expect(startInput().value).toBe("");
});

test("closing the panel retires a validation error instead of parking it out of sight", async () => {
  await mount();
  await respond(0, "held-report-marker");
  await enter("2020-09-16T10:20", "2020-09-15T10:20");
  await apply();
  expect(error()).toContain("The end must");
  expect(startInput().getAttribute("aria-invalid")).toBe("true");
  expect(startInput().getAttribute("aria-describedby")).toBe("usage-range-help usage-range-error");

  // The alert only means something beside the fields that produced it, so it does not outlive
  // the panel — but the draft that produced it does.
  await click(toggle());
  await click(toggle());
  expect(error()).toBeUndefined();
  expect(startInput().value).toBe("2020-09-16T10:20");
  expect(startInput().getAttribute("aria-invalid")).toBe("false");
  expect(startInput().getAttribute("aria-describedby")).toBe("usage-range-help");
  expect(requests).toHaveLength(1);
  expect(container.textContent).toContain("held-report-marker");
});

test("throughput renders in summary, Models and Providers with honest missing-sample feedback", async () => {
  await mount();
  const base = report(requests[0], "measured-model");
  const measured = { throughputTokensPerSec: 20, throughputSamples: 2 };
  const data = { ...base, summary: { ...base.summary, ...measured },
    models: [{ ...base.models[0], ...measured }, { ...base.models[0], model: "unmeasured-model" }],
    providers: [{ ...base.models[0], ...measured }, { ...base.models[0], provider: "anthropic" }],
  };
  await act(async () => { requests[0].resolve(Response.json(data)); });
  const note = en["usage.throughput.title"].replace("{samples}", "2");
  expect(container.querySelector(`.usage-fact[title="${note}"] .usage-fact-value`)?.textContent).toBe("20.0");
  for (const section of ["models", "providers"]) {
    const rows = container.querySelectorAll(`#usage-section-${section} tbody tr`);
    expect(rows[0]?.textContent).toContain("20.0 tok/s");
    expect(rows[0]?.querySelector(`[title="${note}"]`)).not.toBeNull();
    expect(rows[1]?.querySelector(`[title="${en["usage.throughput.unmeasured"]}"]`)?.textContent).toContain("—");
  }
});

for (const invalid of [null, "20", "Infinity", NaN, Infinity, -Infinity, 0, -5]) {
  test(`invalid throughput ${String(invalid)} is unavailable in every display`, async () => {
    await mount();
    const base = report(requests[0], "invalid-throughput-model");
    const metric = { throughputTokensPerSec: invalid, throughputSamples: 2 };
    const data = { ...base, summary: { ...base.summary, ...metric },
      models: [{ ...base.models[0], ...metric }], providers: [{ ...base.models[0], ...metric }],
    };
    // A custom response keeps nonfinite values visible at the GUI boundary; JSON encodes them as null.
    const response = Response.json(data);
    response.json = async () => data;
    await act(async () => { requests[0].resolve(response); });
    if (invalid !== 0) {
      expect(container.textContent).toContain(en["usage.loadError"]);
      expect(container.textContent).not.toContain("invalid-throughput-model");
      return;
    }
    const title = en["usage.throughput.unmeasured"];
    expect(container.querySelector(`.usage-fact[title="${title}"] .usage-fact-value`)?.textContent).toBe("—");
    for (const section of ["models", "providers"]) {
      const cell = container.querySelector(`#usage-section-${section} tbody td[title="${title}"]`);
      expect(cell?.textContent).toBe("—");
      expect(cell?.querySelector(".sr-only")).toBeNull();
    }
  });
}
