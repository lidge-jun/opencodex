import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import { DICTS, LOCALES } from "../src/i18n/shared";
import { dayModelTokenCoverage } from "../src/components/v2-usage/usage-model";
import { isUsageReport } from "../src/components/v2-usage/usage-validation";
import Usage from "../src/pages/Usage";

const globals = [
  "document", "window", "navigator", "localStorage", "sessionStorage", "fetch",
  "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT",
] as const;

let previous: Record<(typeof globals)[number], PropertyDescriptor | undefined>;
let win: Window;
let root: Root | null = null;

function isoDay(offset = 0): string {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() + offset);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])) as typeof previous;
  win = new Window({ url: "http://localhost/#dashboard" });
  class TestResizeObserver {
    observe() {}
    disconnect() {}
  }
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
    sessionStorage: { configurable: true, value: win.sessionStorage },
    ResizeObserver: { configurable: true, value: TestResizeObserver },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  clearClientResourceStoresForTests();
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  clearClientResourceStoresForTests();
  win.close();
  for (const key of globals) {
    const descriptor = previous[key];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_500;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out: ${document.body.innerHTML}`);
    await act(async () => { await new Promise(resolve => win.setTimeout(resolve, 10)); });
  }
}

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  root = createRoot(container);
  await act(async () => { root!.render(<LanguageProvider>{node}</LanguageProvider>); });
  return container;
}

function payload(models: Array<Record<string, unknown>>) {
  const yesterday = isoDay(-1);
  const today = isoDay();
  return {
    range: "30d",
    surface: "all",
    sourceFilter: { client: "all", device: { kind: "all" } }, legacyUnclassifiedRequests: 0,
    since: null,
    generatedAt: Date.now(),
    summary: {
      requests: 7, measuredRequests: 7, reportedRequests: 7, unreportedRequests: 0,
      unsupportedRequests: 0, estimatedRequests: 0, inputTokens: 70, outputTokens: 30,
      cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 100, coverageRatio: 1,
    },
    days: [
      { date: yesterday, requests: 2, measuredRequests: 2, reportedRequests: 2, totalTokens: 25, models: [] },
      { date: today, requests: 5, measuredRequests: 5, reportedRequests: 5, totalTokens: 75, models },
    ],
    models: [], providers: [], historyTruncated: false, truncatedPrefixBytes: 0,
    entriesTruncated: false, entriesDropped: 0,
  };
}

const MODELS = [
  { provider: "openai", model: "unknown-image", requests: 1, totalTokens: 0, attemptCount: 1, measuredAttempts: 0 },
  { provider: "openai", model: "zero-image", requests: 1, totalTokens: 0, attemptCount: 1, measuredAttempts: 1 },
  { provider: "openai", model: "mixed-image", requests: 3, totalTokens: 12, attemptCount: 3, measuredAttempts: 2, measuredTotalTokens: 9 },
  { provider: "openai", model: "legacy-image", requests: 1, totalTokens: 7 },
  { provider: "openai", model: "unreported-image", requests: 2, totalTokens: 17, attemptCount: 2, measuredAttempts: 0 },
];

test("day model coverage states map legacy, unavailable, zero, complete, and partial", () => {
  expect(dayModelTokenCoverage({})).toEqual({ kind: "legacy" });
  expect(dayModelTokenCoverage({ attemptCount: 2 })).toEqual({ kind: "legacy" });
  expect(dayModelTokenCoverage({ attemptCount: 1, measuredAttempts: 0 })).toEqual({ kind: "unavailable" });
  expect(dayModelTokenCoverage({ attemptCount: 1, measuredAttempts: 1 })).toEqual({ kind: "complete" });
  expect(dayModelTokenCoverage({ attemptCount: 3, measuredAttempts: 2 })).toEqual({ kind: "partial", measured: 2, total: 3 });
  expect(dayModelTokenCoverage({ attemptCount: 1, measuredAttempts: 2 })).toEqual({ kind: "legacy" });
  expect(dayModelTokenCoverage({ attemptCount: 1.5, measuredAttempts: 1 })).toEqual({ kind: "legacy" });
});

test("report validation accepts optional coverage fields and localizes all new labels", () => {
  expect(isUsageReport(payload(MODELS))).toBe(true);
  expect(isUsageReport(payload([{ ...MODELS[0], measuredAttempts: -1 }]))).toBe(false);
  expect(isUsageReport(payload([{ ...MODELS[0], measuredAttempts: 0.5 }]))).toBe(false);
  expect(isUsageReport(payload([{ ...MODELS[0], measuredAttempts: 2 }]))).toBe(false);
  expect(isUsageReport(payload([{ ...MODELS[0], attemptCount: undefined, measuredAttempts: 0 }]))).toBe(false);
  const invalidModelsPayload = payload(MODELS);
  invalidModelsPayload.models = [{ ...MODELS[2], measuredTotalTokens: 2, measuredAttempts: 0 }] as never;
  expect(isUsageReport(invalidModelsPayload)).toBe(false);
  for (const { code } of LOCALES) {
    expect(DICTS[code]["usageV2.dayModelUnavailable"]).toBeTruthy();
    expect(DICTS[code]["usageV2.dayModelPartial"]).toBeTruthy();
    expect(DICTS[code]["usageV2.dayModelCoverage"]).toBeTruthy();
  }
  expect(DICTS.de["usageV2.dayModelUnavailable"]).toBe("Nicht verfügbar");
});

test("a count-only partial row never labels the combined recorded total as a measured subtotal", async () => {
  const countOnly = MODELS.map(row => row.model === "mixed-image"
    ? { provider: "openai", model: "mixed-image", requests: 3, totalTokens: 12, attemptCount: 3, measuredAttempts: 2 }
    : row);
  globalThis.fetch = (async () => Response.json(payload(countOnly))) as typeof fetch;
  const container = await mount(<Usage apiBase="http://usage-day-model-count-only" />);
  await waitFor(() => container.querySelectorAll(".daybar").length === 30);
  const bars = container.querySelectorAll<HTMLElement>(".daybar");
  await act(async () => { bars[bars.length - 1]!.focus(); });
  const mixed = Array.from(document.querySelectorAll<HTMLElement>(".daybar-tip-row"))
    .find(row => row.querySelector(".daybar-tip-name")?.textContent === "mixed-image")!;
  expect(mixed.querySelector(".daybar-tip-val")?.textContent).toContain("Unavailable");
  expect(mixed.querySelector(".daybar-tip-val")?.textContent).not.toContain("12");
  expect(mixed.querySelector(".sr-only")?.textContent).toBe("2 of 3 measured");
});

test("daily model rows show unavailable, zero, partial subtotal, and legacy totals", async () => {
  globalThis.fetch = (async () => Response.json(payload(MODELS))) as typeof fetch;
  const container = await mount(<Usage apiBase="http://usage-day-model-en" />);
  await waitFor(() => container.querySelectorAll(".daybar").length === 30);
  const bars = container.querySelectorAll<HTMLElement>(".daybar");
  await act(async () => { bars[bars.length - 1]!.focus(); });
  const activeBar = bars[bars.length - 1]!;
  const tooltip = document.querySelector<HTMLElement>(".daybar-tip")!;
  const describedBy = activeBar.getAttribute("aria-describedby");
  expect(describedBy).toBe(tooltip.id);
  expect(tooltip.getAttribute("role")).toBe("tooltip");
  expect(document.getElementById(describedBy!)).toBe(tooltip);
  const activeMixedVal = Array.from(tooltip.querySelectorAll<HTMLElement>(".daybar-tip-row"))[3]!
    .querySelector<HTMLElement>(".daybar-tip-val")!;
  expect(activeMixedVal.querySelector(".sr-only")?.textContent).toBe("2 of 3 measured");
  expect(tooltip.textContent).toContain("2 of 3 measured");
  expect(tooltip.textContent).toContain("0 of 2 measured");
  expect(bars[0]!.getAttribute("aria-describedby")).toBeNull();
  const rows = Array.from(document.querySelectorAll<HTMLElement>(".daybar-tip-row")).slice(1);
  expect(rows).toHaveLength(5);

  expect(rows[0]!.textContent).toContain("Unavailable");
  expect(rows[0]!.textContent).not.toMatch(/\b0\b/);
  expect(rows[0]!.querySelector(".daybar-tip-val")?.getAttribute("title")).toBeNull();
  expect(rows[1]!.querySelector(".daybar-tip-val")?.textContent).toBe("0");
  const mixedVal = rows[2]!.querySelector<HTMLElement>(".daybar-tip-val")!;
  expect(mixedVal.textContent).toContain("9");
  expect(mixedVal.textContent).not.toContain("12");
  expect(mixedVal.textContent).toContain("(partial)");
  expect(mixedVal.querySelector(".sr-only")?.textContent).toBe("2 of 3 measured");
  expect(mixedVal.getAttribute("title")).toBe("2 of 3 measured");
  expect(rows[3]!.querySelector(".daybar-tip-val")?.textContent).toBe("7");
  expect(rows[3]!.textContent).not.toContain("Unavailable");
  expect(rows[3]!.textContent).not.toContain("partial");
  const unreportedVal = rows[4]!.querySelector<HTMLElement>(".daybar-tip-val")!;
  expect(unreportedVal.textContent).toContain("17");
  expect(unreportedVal.textContent).toContain("Unavailable");
  expect(unreportedVal.textContent).not.toContain("partial");
  expect(unreportedVal.querySelector(".sr-only")?.textContent).toBe("0 of 2 measured");
  expect(unreportedVal.getAttribute("title")).toBe("0 of 2 measured");
  expect([...rows].map(row => row.querySelector(".daybar-tip-name")?.textContent)).toEqual([
    "unknown-image", "zero-image", "mixed-image", "legacy-image", "unreported-image",
  ]);
  await act(async () => { activeBar.blur(); });
  expect(activeBar.getAttribute("aria-describedby")).toBeNull();
  expect(document.querySelector(".daybar-tip")).toBeNull();
});

test("a focused day keeps its coverage description while the pointer inspects another day", async () => {
  const models = MODELS.map(row => row.model === "mixed-image"
    ? { ...row, model: "gpt-5.6-sol", measuredTotalTokens: 9 } : row);
  const neighbor = payload(models);
  neighbor.days[0]!.models = [{ provider: "openai", model: "neighbor-image", requests: 2, totalTokens: 25, attemptCount: 2, measuredAttempts: 2, measuredTotalTokens: 25 }];
  globalThis.fetch = (async () => Response.json(neighbor)) as typeof fetch;
  const container = await mount(<Usage apiBase="http://usage-day-model-pointer" />);
  await waitFor(() => container.querySelectorAll(".daybar").length === 30);
  const bars = container.querySelectorAll<HTMLElement>(".daybar");
  const focusedBar = bars[bars.length - 1]!;
  const hoveredBar = bars[bars.length - 2]!;
  await act(async () => { focusedBar.focus(); });
  const enter = new win.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" });
  Object.defineProperty(enter, "pointerType", { value: "mouse" });
  await act(async () => { hoveredBar.dispatchEvent(enter as unknown as Event); });
  const hoverTip = document.querySelector<HTMLElement>(".daybar-tip")!;
  const focusedTipId = focusedBar.getAttribute("aria-describedby");
  expect(focusedTipId).toBeTruthy();
  expect(hoverTip.id).not.toBe(focusedTipId);
  const fallback = document.getElementById(focusedTipId!)!;
  expect(fallback.id).toBe(focusedTipId);
  expect(fallback.hidden).toBe(true);
  expect(fallback.textContent).toContain("gpt-5.6-sol");
  expect(fallback.textContent).not.toContain("[object Object]");
  expect(fallback.textContent).toContain("9");
  expect(fallback.textContent).toContain("2 of 3 measured");
  expect(hoverTip.textContent).toContain("neighbor-image");
  const leave = new win.PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" });
  Object.defineProperty(leave, "pointerType", { value: "mouse" });
  await act(async () => { hoveredBar.dispatchEvent(leave as unknown as Event); });
  await waitFor(() => {
    const tip = document.querySelector<HTMLElement>(".daybar-tip");
    return tip !== null && focusedBar.getAttribute("aria-describedby") === tip.id;
  });
  const restored = document.querySelector<HTMLElement>(".daybar-tip")!;
  expect(restored.id).not.toBe(focusedTipId);
  expect(restored.getAttribute("role")).toBe("tooltip");
  expect(restored.textContent).toContain("2 of 3 measured");
});

test("translated partial marker and accessible count survive a narrow tooltip viewport", async () => {
  Object.defineProperties(win, {
    innerWidth: { configurable: true, value: 320 },
    innerHeight: { configurable: true, value: 240 },
  });
  win.localStorage.setItem("ocx-lang", "de");
  globalThis.fetch = (async () => Response.json(payload(MODELS))) as typeof fetch;
  const container = await mount(<Usage apiBase="http://usage-day-model-de" />);
  await waitFor(() => document.documentElement.lang === "de" && container.querySelectorAll(".daybar").length === 30);
  const bars = container.querySelectorAll<HTMLElement>(".daybar");
  await act(async () => { bars[bars.length - 1]!.focus(); });
  const activeBar = bars[bars.length - 1]!;
  const tooltip = document.querySelector<HTMLElement>(".daybar-tip")!;
  expect(activeBar.getAttribute("aria-describedby")).toBe(tooltip.id);
  expect(tooltip.textContent).toContain("2 von 3 gemessen");
  expect(tooltip.textContent).toContain("0 von 2 gemessen");
  const rows = Array.from(document.querySelectorAll<HTMLElement>(".daybar-tip-row")).slice(1);
  expect(rows[0]!.textContent).toContain("Nicht verfügbar");
  const mixedVal = rows[2]!.querySelector<HTMLElement>(".daybar-tip-val")!;
  expect(mixedVal.textContent).toContain("(teilweise)");
  expect(mixedVal.querySelector(".sr-only")?.textContent).toBe("2 von 3 gemessen");
  const unreportedVal = rows[4]!.querySelector<HTMLElement>(".daybar-tip-val")!;
  expect(unreportedVal.textContent).toContain("17");
  expect(unreportedVal.textContent).toContain("Nicht verfügbar");
  expect(unreportedVal.querySelector(".sr-only")?.textContent).toBe("0 von 2 gemessen");
  expect(parseFloat(tooltip.style.maxWidth)).toBeLessThanOrEqual(240);
  expect(tooltip.style.left).toBeTruthy();
  const css = await Bun.file(new URL("../src/design/pages/usage.css", import.meta.url)).text();
  expect(css).toMatch(/\.daybar-tip \.daybar-tip-row \{[^}]*min-width: 0/);
  expect(css).toMatch(/\.daybar-tip \.daybar-tip-val \{[^}]*white-space: nowrap/);
});

test("legacy zero daily model is unavailable while measured zero remains zero", async () => {
  const models = [{ provider: "openai", model: "legacy-zero", requests: 3, totalTokens: 0 }, MODELS[1]!];
  globalThis.fetch = (async () => Response.json(payload(models))) as typeof fetch;
  const container = await mount(<Usage apiBase="http://usage-legacy-zero" />);
  await waitFor(() => container.querySelectorAll(".daybar").length === 30);
  const bars = container.querySelectorAll<HTMLElement>(".daybar");
  await act(async () => { bars[bars.length - 1]!.focus(); });
  const rows = Array.from(document.querySelectorAll<HTMLElement>(".daybar-tip-row"));
  const value = (name: string) => rows.find(row => row.querySelector(".daybar-tip-name")?.textContent === name)?.querySelector(".daybar-tip-val")?.textContent;
  expect(value("legacy-zero")).toBe("Unavailable");
  expect(value("zero-image")).toBe("0");
});

test("legacy report without coverage fields renders unavailable coverage", async () => {
  const legacy = payload([]);
  for (const row of [legacy.summary, ...legacy.days]) {
    for (const key of ["measuredRequests", "reportedRequests", "unreportedRequests", "unsupportedRequests", "estimatedRequests", "coverageRatio"]) Reflect.deleteProperty(row, key);
  }
  legacy.models = [{ provider: "openai", model: "legacy", requests: 3, totalTokens: 0, inputTokens: 0, outputTokens: 0, shareRatio: 0 }] as never;
  legacy.providers = [{ provider: "openai", requests: 3, totalTokens: 0, shareRatio: 0 }] as never;
  Object.assign(legacy, { apps: [{ client: "codex", requests: 3, totalTokens: 0, pricedRequests: 0, unpricedRequests: 3, shareRatio: 0 }] });
  expect(isUsageReport(legacy)).toBe(true);
  expect(isUsageReport({ ...legacy, summary: { ...legacy.summary, measuredRequests: -1 } })).toBe(false);
  globalThis.fetch = (async () => Response.json(legacy)) as typeof fetch;
  const container = await mount(<Usage apiBase="http://usage-legacy-report" />);
  await waitFor(() => container.querySelectorAll(".daybar").length === 30);
  expect(container.textContent).toContain("Unavailable");
  expect(container.textContent).not.toContain("NaN");
});
