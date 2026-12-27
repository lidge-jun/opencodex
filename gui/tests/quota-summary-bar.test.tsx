import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import QuotaSummaryBar, { QuotaSummaryChips } from "../src/components/quota-summary-bar/QuotaSummaryBar";
import { en } from "../src/i18n/en";
import { I18nContext, type TFn, type TKey } from "../src/i18n/shared";
import { freshQuotaReportsFromResponse } from "../src/provider-workspace/report";
import { buildQuotaSummary } from "../src/quota-summary";

const globals = ["document", "window", "navigator", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/#dashboard" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    requestAnimationFrame: { configurable: true, value: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) },
    cancelAnimationFrame: { configurable: true, value: (id: number) => clearTimeout(id) },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  testWindow.close();
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
});

const now = Date.now();
const t = ((key: string) => key) as unknown as TFn;
const rows = buildQuotaSummary(freshQuotaReportsFromResponse([
  { provider: "openai", label: "OpenAI (Codex login)", updatedAt: now, quota: { weeklyPercent: 69, updatedAt: now } },
  { provider: "xai", label: "xAI Grok", updatedAt: now, quota: { weeklyPercent: 74, updatedAt: now } },
  { provider: "kimi", label: "Kimi", updatedAt: now, quota: { weeklyPercent: 31, updatedAt: now } },
], now), provider => provider);

async function mount(renderRows = rows, renderT: TFn = t, renderNow?: number) {
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(<QuotaSummaryChips rows={renderRows} t={renderT} locale="en" now={renderNow} />);
  });
  const list = container.querySelector("ul")!;
  return {
    container,
    list,
    chip: (label: string) => [...container.querySelectorAll("a.quota-summary-chip")]
      .find(element => element.textContent?.includes(label)) as unknown as HTMLAnchorElement,
    buttons: () => [...container.querySelectorAll("button.quota-summary-scroll")] as unknown as HTMLButtonElement[],
    unmount: () => act(async () => { root.unmount(); }),
  };
}

test("WorkBuddy chip names unavailable credits so frozen funds are not called used", async () => {
  const workbuddy = buildQuotaSummary(freshQuotaReportsFromResponse([
    { provider: "workbuddy-ai", label: "WorkBuddy AI", updatedAt: now, quota: {
      updatedAt: now, workbuddyCredits: { total: 100, used: 0, remaining: 0, frozen: 100, groups: [] },
    } },
  ], now), provider => provider);
  const view = await mount(workbuddy);
  expect(view.chip("WorkBuddy AI").textContent).toContain("quotaSummary.creditsUnavailable");
  expect(view.chip("WorkBuddy AI").textContent).toContain("100%");
  await view.unmount();
});

test("WorkBuddy chip rounds its informational percentage to the nearest whole number", async () => {
  const workbuddy = buildQuotaSummary(freshQuotaReportsFromResponse([
    { provider: "workbuddy-ai", label: "WorkBuddy AI", updatedAt: now, quota: {
      updatedAt: now, workbuddyCredits: { total: 100, used: 89.6, remaining: 10.4, frozen: 0, groups: [] },
    } },
  ], now), provider => provider);
  const view = await mount(workbuddy);
  expect(view.chip("WorkBuddy AI").textContent).toContain("90%");
  await view.unmount();
});

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new testWindow.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event);
  });
}

test("Mistral quota chip shows budget amounts and plan in its actual popover", async () => {
  const reports = freshQuotaReportsFromResponse([{ provider: "mistral", updatedAt: now, quota: { updatedAt: now, customWindows: [
    { label: "API budget", displayLabel: "API budget (EUR 2.50 of EUR 20.00 used; EDU)", percent: 12.5 },
    { label: "Vibe budget", displayLabel: "Vibe budget (EUR 0.20 of EUR 10.00 used; EDU)", percent: 2 },
  ] } }], now);
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(container);
  await act(async () => { root.render(<QuotaSummaryChips rows={buildQuotaSummary(reports, name => name)} t={t} locale="en" />); });
  const chip = container.querySelector("a.quota-summary-chip")!;
  await act(async () => { chip.dispatchEvent(new testWindow.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }) as never); });
  const popover = container.querySelector(".quota-summary-popover")!;
  expect(popover.textContent).toContain("API budget (EUR 2.50 of EUR 20.00 used; EDU)");
  expect(popover.textContent).toContain("Vibe budget (EUR 0.20 of EUR 10.00 used; EDU)");
  await act(async () => { root.unmount(); });
});

/** happy-dom does no layout, so the scroll metrics a real browser would report are stubbed. */
async function scrollMetrics(list: HTMLElement, metrics: { scrollWidth: number; clientWidth: number; scrollLeft: number }) {
  for (const [key, value] of Object.entries(metrics)) Object.defineProperty(list, key, { configurable: true, value });
  await act(async () => { list.dispatchEvent(new testWindow.Event("scroll") as unknown as Event); });
}

test("every chip is a link to its provider's Accounts tab, and a click follows it", async () => {
  const view = await mount();
  expect(view.chip("xAI Grok").getAttribute("href")).toBe("#providers?provider=xai&tab=accounts");
  await click(view.chip("xAI Grok"));
  expect(testWindow.location.hash).toBe("#providers?provider=xai&tab=accounts");
  expect(view.container.querySelector(".quota-summary-popover")).toBeNull();
  await view.unmount();
});

test("popover placement shares the rounded gap with its hover bridge and updates on scroll", async () => {
  const view = await mount();
  const chip = view.chip("xAI Grok");
  let bottom = 28.25;
  Object.defineProperty(chip, "getBoundingClientRect", {
    configurable: true,
    value: () => new testWindow.DOMRect(10, bottom - 27, 150, 27),
  });
  await act(async () => {
    chip.dispatchEvent(new testWindow.PointerEvent("pointerover", {
      bubbles: true, pointerType: "mouse", relatedTarget: document.body,
    } as never) as unknown as Event);
  });
  const popover = view.container.querySelector<HTMLElement>(".quota-summary-popover")!;
  expect(popover.style.getPropertyValue("--qs-pop-top")).toBe("35");
  expect(popover.style.getPropertyValue("--qs-pop-gap")).toBe("6.75");
  bottom = 28.75;
  await act(async () => { window.dispatchEvent(new testWindow.Event("scroll") as unknown as Event); });
  expect(popover.style.getPropertyValue("--qs-pop-top")).toBe("36");
  expect(popover.style.getPropertyValue("--qs-pop-gap")).toBe("7.25");
  await view.unmount();
});

test("the hover bridge spans chip edges beyond a narrower popover and follows resize", async () => {
  const view = await mount();
  const chip = view.chip("xAI Grok");
  Object.defineProperty(chip, "getBoundingClientRect", {
    configurable: true, value: () => new testWindow.DOMRect(10, 1, 400, 27),
  });
  await act(async () => {
    chip.dispatchEvent(new testWindow.PointerEvent("pointerover", {
      bubbles: true, pointerType: "mouse", relatedTarget: document.body,
    } as never) as unknown as Event);
  });
  const popover = view.container.querySelector<HTMLElement>(".quota-summary-popover")!;
  let left = 20;
  Object.defineProperty(popover, "getBoundingClientRect", {
    configurable: true, value: () => new testWindow.DOMRect(left, 35, 260, 100),
  });
  await act(async () => { window.dispatchEvent(new testWindow.Event("scroll") as unknown as Event); });
  expect(popover.style.getPropertyValue("--qs-bridge-left")).toBe("-10");
  expect(popover.style.getPropertyValue("--qs-bridge-right")).toBe("-130");
  left = 30;
  await act(async () => { window.dispatchEvent(new testWindow.Event("resize") as unknown as Event); });
  expect(popover.style.getPropertyValue("--qs-bridge-left")).toBe("-20");
  expect(popover.style.getPropertyValue("--qs-bridge-right")).toBe("-120");
  await view.unmount();
});

test("following the link that is already current re-announces it", async () => {
  const view = await mount();
  // The first navigation's own hashchange may arrive asynchronously; let it land before counting.
  const navigated = new Promise<void>(resolve => testWindow.addEventListener("hashchange", () => resolve(), { once: true }));
  await click(view.chip("Kimi"));
  await act(async () => { await navigated; });
  let announced = 0;
  testWindow.addEventListener("hashchange", () => { announced += 1; });
  await click(view.chip("Kimi"));
  expect(testWindow.location.hash).toBe("#providers?provider=kimi&tab=accounts");
  expect(announced).toBe(1);
  await view.unmount();
});

test("the popover account link navigates and preserves modified clicks", async () => {
  const view = await mount();
  await act(async () => {
    view.chip("Kimi").dispatchEvent(new testWindow.PointerEvent("pointerover", {
      bubbles: true, pointerType: "mouse", relatedTarget: document.body,
    } as never) as unknown as Event);
  });
  const popover = view.container.querySelector(".quota-summary-popover")!;
  expect(popover.getAttribute("role")).toBe("group");
  expect(popover.getAttribute("aria-label")).toBe("Kimi");
  const link = popover.querySelector("a")!;
  expect(link.getAttribute("href")).toBe("#providers?provider=kimi&tab=accounts");
  await act(async () => {
    const modified = new testWindow.MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true });
    link.dispatchEvent(modified as unknown as Event);
    expect(modified.defaultPrevented).toBe(false);
  });
  expect(view.container.querySelector(".quota-summary-popover")).not.toBeNull();
  await click(link);
  expect(testWindow.location.hash).toBe("#providers?provider=kimi&tab=accounts");
  expect(view.container.querySelector(".quota-summary-popover")).toBeNull();
  await view.unmount();
});

test("keyboard focus reaches the account link, Escape restores the chip, and outside blur dismisses", async () => {
  const view = await mount();
  const chip = view.chip("Kimi");
  // happy-dom has no input modality: emulate :focus-visible for keyboard focus only.
  Object.defineProperty(chip, "matches", { configurable: true, value: () => true });
  await act(async () => { chip.focus(); });
  const link = view.container.querySelector<HTMLAnchorElement>(".quota-summary-popover-link")!;
  Object.defineProperty(link, "matches", { configurable: true, value: () => true });
  await act(async () => { link.focus(); });
  expect(document.activeElement).toBe(link);
  expect(view.container.querySelector(".quota-summary-popover")).not.toBeNull();
  await act(async () => {
    document.dispatchEvent(new testWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event);
  });
  expect(document.activeElement).toBe(chip);
  expect(chip.getAttribute("aria-expanded")).toBe("false");
  expect(view.container.querySelector(".quota-summary-popover")).toBeNull();
  await act(async () => { chip.blur(); chip.focus(); });
  expect(view.container.querySelector(".quota-summary-popover")).not.toBeNull();
  await act(async () => { chip.blur(); });
  expect(view.container.querySelector(".quota-summary-popover")).toBeNull();
  await view.unmount();
});

test("a touch user can follow the popover account link with one tap", async () => {
  const view = await mount();
  const chip = view.chip("Kimi");
  await act(async () => {
    chip.dispatchEvent(new testWindow.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" } as never) as unknown as Event);
  });
  await click(chip);
  const link = view.container.querySelector(".quota-summary-popover-link")!;
  await act(async () => {
    link.dispatchEvent(new testWindow.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" } as never) as unknown as Event);
  });
  await click(link);
  expect(testWindow.location.hash).toBe("#providers?provider=kimi&tab=accounts");
  expect(view.container.querySelector(".quota-summary-popover")).toBeNull();
  await view.unmount();
});

test("the scroll buttons appear only when the chips overflow, and page the one row", async () => {
  const view = await mount();
  await scrollMetrics(view.list, { scrollWidth: 300, clientWidth: 300, scrollLeft: 0 });
  expect(view.buttons()).toHaveLength(0);

  await scrollMetrics(view.list, { scrollWidth: 1000, clientWidth: 300, scrollLeft: 0 });
  const [prev, next] = view.buttons();
  expect(prev?.textContent).toBe("«");
  expect(next?.textContent).toBe("»");
  // aria-disabled keeps a focused button focusable when it reaches its end.
  expect(prev?.getAttribute("aria-disabled")).toBe("true");
  expect(next?.getAttribute("aria-disabled")).toBe("false");

  const calls: ScrollToOptions[] = [];
  (view.list as unknown as { scrollBy: (options: ScrollToOptions) => void }).scrollBy = options => { calls.push(options); };
  await click(prev!);
  expect(calls).toHaveLength(0);
  await click(next!);
  expect(calls[0]?.left).toBe(240);

  await scrollMetrics(view.list, { scrollWidth: 1000, clientWidth: 300, scrollLeft: 700 });
  expect(view.buttons()[0]?.getAttribute("aria-disabled")).toBe("false");
  expect(view.buttons()[1]?.getAttribute("aria-disabled")).toBe("true");
  await click(view.buttons()[0]!);
  expect(calls[1]?.left).toBe(-240);

  // A chip widened without any scroll or list resize (a late web font): the stored edge says
  // "at end", but the live metrics can still scroll, so » must page instead of ignoring the press.
  Object.defineProperty(view.list, "scrollWidth", { configurable: true, value: 2000 });
  await click(view.buttons()[1]!);
  expect(calls[2]?.left).toBe(240);
  await view.unmount();
});

test("on touch the first tap shows the detail, the second follows the link, and the chip stays usable", async () => {
  const view = await mount();
  const tap = async (label: string) => {
    const chip = view.chip(label);
    await act(async () => {
      chip.dispatchEvent(new testWindow.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" } as never) as unknown as Event);
    });
    await click(chip);
  };
  const tooltip = () => view.container.querySelector(".quota-summary-popover");

  await tap("Kimi");
  expect(tooltip()?.textContent).toContain("Kimi");
  expect(testWindow.location.hash).toBe("#dashboard");
  await tap("Kimi");
  expect(tooltip()).toBeNull();
  expect(testWindow.location.hash).toBe("#providers?provider=kimi&tab=accounts");

  // Another round on another chip, and back on the first: nothing is left inert.
  await tap("xAI Grok");
  expect(tooltip()?.textContent).toContain("xAI Grok");
  await tap("Kimi");
  expect(tooltip()?.textContent).toContain("Kimi");
  await tap("Kimi");
  expect(tooltip()).toBeNull();

  // A keyboard Enter on a chip that was just tapped (detail dismissed with Escape) follows the
  // link instead of being read as a second tap that only reopens the detail.
  await tap("xAI Grok");
  expect(tooltip()?.textContent).toContain("xAI Grok");
  await act(async () => {
    document.dispatchEvent(new testWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event);
  });
  expect(tooltip()).toBeNull();
  await click(view.chip("xAI Grok"));
  expect(testWindow.location.hash).toBe("#providers?provider=xai&tab=accounts");
  await view.unmount();
});

test("a clicked chip keeps its detail closed under the resting pointer until the pointer leaves", async () => {
  const view = await mount();
  const item = view.chip("xAI Grok").parentElement!;
  const pointer = async (type: "pointerover" | "pointerout", relatedTarget: Element | null) => {
    await act(async () => {
      item.dispatchEvent(new testWindow.PointerEvent(type, { bubbles: true, pointerType: "mouse", relatedTarget } as never) as unknown as Event);
    });
  };
  const tooltip = () => view.container.querySelector(".quota-summary-popover");

  await pointer("pointerover", document.body);
  expect(tooltip()?.textContent).toContain("xAI Grok");
  expect(view.chip("xAI Grok").getAttribute("aria-controls")).toBe(tooltip()?.id ?? "missing");
  const table = tooltip()?.querySelector("table");
  expect(table?.id).toBe(`${tooltip()?.id}-table`);
  expect(view.chip("xAI Grok").getAttribute("aria-describedby")).toBe(table?.id ?? "missing");
  expect(table?.getAttribute("aria-label")).toBeNull();
  expect(table?.textContent).toContain("74%");

  await click(view.chip("xAI Grok"));
  expect(tooltip()).toBeNull();
  // Focus moving away must not reopen the detail under a pointer that never moved.
  await act(async () => { view.chip("xAI Grok").dispatchEvent(new testWindow.FocusEvent("focusout", { bubbles: true }) as unknown as Event); });
  expect(tooltip()).toBeNull();

  await pointer("pointerout", document.body);
  await pointer("pointerover", document.body);
  expect(tooltip()?.textContent).toContain("xAI Grok");
  await view.unmount();
});

test("active full standard windows show per-window full labels aligned with #9515 while expired resets and vendor custom windows stay clear", async () => {
  const fixedNow = Date.UTC(2026, 11, 11, 12, 0, 0);
  const future = fixedNow + 3_600_000;
  const past = fixedNow - 60_000;
  const enT = ((key: TKey, params?: Record<string, string | number>) => {
    let text = String(en[key] ?? key);
    if (params) {
      for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
    }
    return text;
  }) as unknown as TFn;

  const reports = freshQuotaReportsFromResponse([
    { provider: "anthropic", label: "Anthropic", updatedAt: fixedNow, quota: { fiveHourPercent: 100, fiveHourResetAt: future, weeklyPercent: 30, updatedAt: fixedNow } },
    { provider: "openai", label: "OpenAI", updatedAt: fixedNow, quota: { fiveHourPercent: 0, weeklyPercent: 100, updatedAt: fixedNow } },
    { provider: "kiro", label: "Kiro", updatedAt: fixedNow, quota: { monthlyPercent: 100, monthlyResetAt: future, updatedAt: fixedNow } },
    { provider: "expired", label: "Expired", updatedAt: fixedNow, quota: { fiveHourPercent: 20, weeklyPercent: 100, weeklyResetAt: past, updatedAt: fixedNow } },
    { provider: "custom", label: "Custom", updatedAt: fixedNow, quota: { weeklyPercent: 30, customWindows: [{ label: "Opus", percent: 100, resetAt: future }], updatedAt: fixedNow } },
  ], fixedNow);
  const summaryRows = buildQuotaSummary(reports, provider => provider, fixedNow);
  expect(summaryRows[0]!.headline.labelKey).toBe("quota.fiveHourLimit");
  expect(summaryRows[0]!.headline.percent).toBe(100);
  expect(summaryRows[1]!.headline.labelKey).toBe("quota.weeklyLimit");
  expect(summaryRows[2]!.headline.labelKey).toBe("quota.monthlyLimit");
  expect(summaryRows[3]!.headline.labelKey).toBe("quota.fiveHourLimit");
  expect(summaryRows[3]!.headline.percent).toBe(20);
  expect(summaryRows[4]!.headline.labelKey).toBe("quota.weeklyLimit");
  expect(summaryRows[4]!.headline.percent).toBe(30);

  const view = await mount(summaryRows, enT, fixedNow);
  const anthropicChip = view.chip("Anthropic");
  expect(anthropicChip.closest("li")?.className).toContain("critical");
  expect(anthropicChip.textContent).toContain("100%");
  expect(anthropicChip.textContent).toContain("5-hour full");
  expect(anthropicChip.textContent).not.toContain("Unavailable");

  const openaiChip = view.chip("OpenAI");
  expect(openaiChip.textContent).toContain("Weekly full");
  expect(openaiChip.textContent).not.toContain("Unavailable");

  const kiroChip = view.chip("Kiro");
  expect(kiroChip.textContent).toContain("Monthly full");

  const expiredChip = view.chip("Expired");
  expect(expiredChip.textContent).toContain("20%");
  expect(expiredChip.textContent).not.toContain("full");

  const customChip = view.chip("Custom");
  expect(customChip.textContent).toContain("30%");
  expect(customChip.textContent).not.toContain("full");

  await act(async () => {
    anthropicChip.dispatchEvent(new testWindow.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }) as unknown as Event);
  });
  const popover = view.container.querySelector(".quota-summary-popover");
  expect(popover?.textContent).toMatch(/5-hour 100%, resets \d{2}:\d{2}/);
  expect(popover?.textContent).not.toContain("Unavailable");
  expect(popover?.textContent).toContain("30%");

  await act(async () => {
    openaiChip.dispatchEvent(new testWindow.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }) as unknown as Event);
  });
  const popovers = [...view.container.querySelectorAll(".quota-summary-popover")];
  expect(popovers.some(el => el.textContent?.includes("Weekly 100%") && !el.textContent?.includes("resets"))).toBe(true);
  await view.unmount();
});

test("mounted QuotaSummaryBar recomputes headline and severity back to weekly 45% once an exhausted 5-hour window crosses its reset without refetching", async () => {
  const enT = ((key: TKey, params?: Record<string, string | number>) => {
    let text = String(en[key] ?? key);
    if (params) {
      for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
    }
    return text;
  }) as unknown as TFn;

  const start = Date.now();
  const resetAt = start + 150;
  let fetches = 0;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (!String(input).endsWith("/api/provider-quotas")) throw new Error(`Unexpected fetch: ${String(input)}`);
    fetches++;
    return Response.json({
      reports: [{
        provider: "openai",
        label: "OpenAI",
        updatedAt: start,
        quota: { weeklyPercent: 45, fiveHourPercent: 100, fiveHourResetAt: resetAt, updatedAt: start },
      }],
    });
  }) as unknown as typeof fetch;

  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <I18nContext.Provider value={{ locale: "en", setLocale: () => {}, t: enT }}>
          <QuotaSummaryBar apiBase="http://localhost:19382-reset" />
        </I18nContext.Provider>,
      );
    });

    const item = () => container.querySelector("li.quota-summary-item");
    const headlinePct = () => container.querySelector(".quota-summary-pct")?.textContent;
    expect(Date.now()).toBeLessThan(resetAt);
    expect(headlinePct()).toBe("100%");
    expect(item()?.className).toContain("quota-summary-item--critical");
    expect(container.textContent).toContain("5-hour full");
    expect(fetches).toBe(1);

    await act(async () => {
      await Bun.sleep(Math.max(0, resetAt - Date.now()) + 60);
    });

    expect(headlinePct()).toBe("45%");
    expect(item()?.className).toContain("quota-summary-item--normal");
    expect(container.textContent).not.toContain("5-hour full");
    expect(fetches).toBe(1);
  } finally {
    await act(async () => { root.unmount(); });
    globalThis.fetch = previousFetch;
  }
});

test("Antigravity OAuth and ACP render as separate multi-family chips and surface exhausted sibling families with unified pill status", async () => {
  const fixedNow = Date.UTC(2026, 11, 11, 12, 0, 0);
  const future = fixedNow + 3_600_000;
  const enT = ((key: TKey, params?: Record<string, string | number>) => {
    let text = String(en[key] ?? key);
    if (params) {
      for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
    }
    return text;
  }) as unknown as TFn;

  const reports = freshQuotaReportsFromResponse([
    {
      provider: "google-antigravity",
      label: "Antigravity OAuth",
      source: "google-antigravity:retrieveUserQuotaSummary",
      updatedAt: fixedNow,
      quota: {
        updatedAt: fixedNow,
        customWindows: [
          { label: "Gem", percent: 18, resetAt: future },
          { label: "Cla", percent: 100, resetAt: future },
          { label: "gemini-3.5-pro", modelId: "gemini-3.5-pro", percent: 42, resetAt: future },
        ],
      },
    },
    {
      provider: "agy-acp",
      label: "Antigravity ACP",
      source: "agy-acp:usage",
      updatedAt: fixedNow,
      quota: {
        updatedAt: fixedNow,
        customWindows: [
          { label: "Gem", percent: 72, resetAt: future },
          { label: "Cla", percent: 5, resetAt: future },
        ],
      },
    },
  ], fixedNow);

  const summaryRows = buildQuotaSummary(reports, provider => provider, fixedNow);
  const view = await mount(summaryRows, enT, fixedNow);

  const oauthChip = view.chip("Antigravity OAuth");
  const acpChip = view.chip("Antigravity ACP");
  expect(oauthChip).toBeTruthy();
  expect(acpChip).toBeTruthy();
  expect(oauthChip.getAttribute("href")).toBe("#providers?provider=google-antigravity&tab=accounts");
  expect(acpChip.getAttribute("href")).toBe("#providers?provider=agy-acp&tab=accounts");

  // OAuth chip shows both Gem and Cla side-by-side, excludes per-model diagnostic from the chip, and flags critical.
  expect(oauthChip.textContent).toContain("Gem: 18%");
  expect(oauthChip.textContent).toContain("Cla: 100%");
  expect(oauthChip.textContent).not.toContain("gemini-3.5-pro");
  expect(oauthChip.closest("li")?.className).toContain("quota-summary-item--critical");
  expect(oauthChip.querySelector(".quota-summary-flag")).not.toBeNull();

  // ACP chip stays separate with warn severity from Gem 72%.
  expect(acpChip.textContent).toContain("Gem: 72%");
  expect(acpChip.textContent).toContain("Cla: 5%");
  expect(acpChip.closest("li")?.className).toContain("quota-summary-item--warn");

  // Hovering OAuth opens the popover with unified exhausted pill status and full breakdown including diagnostic row.
  await act(async () => {
    oauthChip.dispatchEvent(new testWindow.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }) as unknown as Event);
  });
  const popover = view.container.querySelector(".quota-summary-popover")!;
  expect(popover.querySelector('[data-quota-status="exhausted"]')).not.toBeNull();
  expect(popover.textContent).toMatch(/Cla full, resets \d{2}:\d{2}/);
  expect(popover.textContent).toContain("gemini-3.5-pro");
  await view.unmount();
});

test("mounted QuotaSummaryBar recomputes a 95% multi-family Antigravity window back to its weekly sibling once its reset crosses", async () => {
  const enT = ((key: TKey, params?: Record<string, string | number>) => {
    let text = String(en[key] ?? key);
    if (params) {
      for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
    }
    return text;
  }) as unknown as TFn;

  const start = Date.now();
  const resetAt = start + 150;
  let fetches = 0;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (!String(input).endsWith("/api/provider-quotas")) throw new Error(`Unexpected fetch: ${String(input)}`);
    fetches++;
    return Response.json({
      reports: [{
        provider: "google-antigravity",
        label: "Antigravity (OAuth)",
        source: "google-antigravity:retrieveUserQuotaSummary",
        updatedAt: start,
        quota: {
          updatedAt: start,
          customWindows: [
            { label: "Gem", percent: 15, resetAt: start + 3_600_000 },
            { label: "Cla", percent: 95, resetAt },
            { label: "Cla (Weekly)", percent: 40, resetAt: start + 3_600_000 },
          ],
        },
      }],
    });
  }) as unknown as typeof fetch;

  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <I18nContext.Provider value={{ locale: "en", setLocale: () => {}, t: enT }}>
          <QuotaSummaryBar apiBase="http://localhost:19383-agy-reset" />
        </I18nContext.Provider>,
      );
    });

    const item = () => container.querySelector("li.quota-summary-item");
    expect(item()?.className).toContain("quota-summary-item--critical");
    expect(container.textContent).toContain("Cla: 95%");
    expect(fetches).toBe(1);

    await act(async () => {
      await Bun.sleep(Math.max(0, resetAt - Date.now()) + 60);
    });

    expect(item()?.className).toContain("quota-summary-item--normal");
    expect(container.textContent).toContain("Cla: 40%");
    expect(fetches).toBe(1);
  } finally {
    await act(async () => { root.unmount(); });
    globalThis.fetch = previousFetch;
  }
});

test("multi-family exhausted badge includes the reset date when the blocking reset is more than 24h away", async () => {
  const fixedNow = Date.UTC(2026, 11, 11, 12, 0, 0);
  const reset2h = fixedNow + 2 * 3_600_000;
  const reset95h = fixedNow + 95 * 3_600_000;
  const enT = ((key: TKey, params?: Record<string, string | number>) => {
    let text = String(en[key] ?? key);
    if (params) {
      for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
    }
    return text;
  }) as unknown as TFn;

  const reports = freshQuotaReportsFromResponse([
    {
      provider: "google-antigravity",
      label: "Antigravity (OAuth)",
      source: "google-antigravity:retrieveUserQuotaSummary",
      updatedAt: fixedNow,
      quota: {
        updatedAt: fixedNow,
        customWindows: [
          { label: "Gem", percent: 15, resetAt: reset2h },
          { label: "Cla", percent: 100, resetAt: reset2h },
          { label: "Cla (Weekly)", percent: 99.6, resetAt: reset95h },
        ],
      },
    },
  ], fixedNow);

  const view = await mount(buildQuotaSummary(reports, provider => provider, fixedNow), enT, fixedNow);
  const chip = view.chip("Antigravity (OAuth)");
  await act(async () => {
    chip.dispatchEvent(new testWindow.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }) as unknown as Event);
  });
  const badge = view.container.querySelector(".quota-summary-popover .quota-summary-badge");
  // 95h past Dec 11 12:00 UTC lands on Dec 15 (includes date + clock, not bare HH:MM).
  expect(badge?.textContent?.trim()).toMatch(/^Cla full, resets .*Dec.*, \d{2}:\d{2}$/);
  await view.unmount();
});

test("a full model in the details or named Argon chip never sets a provider badge", async () => {
  const reports = {
    "google-antigravity": { quota: { customWindows: [
      { label: "Gem", percent: 20 }, { label: "Argon", modelId: "gemini-4-argon", percent: 100 },
      { label: "Cla", scope: "model", percent: 100 },
    ] } },
  };
  const view = await mount(buildQuotaSummary(reports, () => "Antigravity", now), key => en[key], now);
  const chip = view.chip("Antigravity");
  expect(chip.textContent).toContain("Model · Argon: 100%");
  expect(chip.textContent).not.toContain("Cla: 100%");
  expect(chip.querySelector(".quota-summary-flag")).toBeNull();
  await act(async () => {
    chip.dispatchEvent(new testWindow.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }) as unknown as Event);
  });
  const popover = view.container.querySelector(".quota-summary-popover")!;
  expect(popover.querySelector("[data-quota-status]")).toBeNull();
  const model = [...popover.querySelectorAll("tr")].find(row => row.querySelector("th")?.textContent === "Model · Cla");
  expect(model?.getAttribute("data-quota-tier")).toBe("exhausted");
  expect(model?.querySelector(".quota-summary-row-pct")?.textContent).toBe("100%");
  await view.unmount();
});
