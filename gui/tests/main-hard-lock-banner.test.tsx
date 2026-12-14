import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MainHardLockBanner } from "../src/components/main-hard-lock-banner";
import { LanguageProvider } from "../src/i18n/provider";

test("blocked windows display their individual limits and actions", () => {
  const policy = { enabled: true, state: "blocked" as const, windows: [
    { kind: "short" as const, period: "short" as const, state: "blocked" as const, percent: 98, threshold: 98 },
    { kind: "long" as const, period: "weekly" as const, state: "blocked" as const, percent: 99, threshold: 98 },
  ] };
  const html = renderToStaticMarkup(<LanguageProvider><MainHardLockBanner policy={policy} apiBase="" onChanged={async () => true} /></LanguageProvider>);
  expect(html).toContain("98% / limit 98%");
  expect(html).toContain("Use until 100%");
  expect(html).toContain("reset time unknown");
});

import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { parseHardLockOverrides, parseHardLockWindows } from "../src/main-hard-lock-parse";

const short = { kind: "short" as const, period: "short" as const, state: "blocked" as const, percent: 98, threshold: 98, resetAt: Date.now() + 3600000 };
const long = { kind: "long" as const, period: "weekly" as const, state: "blocked" as const, percent: 99, threshold: 98, resetAt: Date.now() + 7200000 };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const globals = ["document", "window", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;

async function interact(windows: MainAccountHardLockStatus["windows"], run: (ctx: { host: HTMLElement; click: (label: string, index?: number) => Promise<void>; writes: Record<string, unknown>[]; finish: (r: Response) => void; rerender: (windows: MainAccountHardLockStatus["windows"], identity?: string) => Promise<void> }) => Promise<void>, options: { pending?: boolean; overrides?: unknown[]; identity?: string } = {}) {
  const previous = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)]));
  const win = new Window({ url: "http://localhost/" });
  let root: Root | undefined;
  let finish!: (r: Response) => void;
  const writes: Record<string, unknown>[] = [];
  try {
    Object.defineProperty(win.navigator, "language", { value: "en-US", configurable: true });
    for (const key of ["document", "window", "navigator", "localStorage"] as const) Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? win : win[key] });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
    globalThis.fetch = (async (_input, init) => {
      if (init?.method === "PUT") {
        writes.push(JSON.parse(String(init.body)));
        return options.pending ? await new Promise<Response>(resolve => { finish = resolve; }) : response({ mainAccountHardLockOverrides: [] });
      }
      return response({ mainAccountHardLock: { overrides: options.overrides ?? [] } });
    }) as typeof fetch;
    const host = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");
    await act(async () => { root = createRoot(host); root.render(<LanguageProvider><MainHardLockBanner apiBase="" identity={options.identity} policy={{ enabled: true, state: "blocked", windows }} onChanged={async () => true} /></LanguageProvider>); });
    const click = async (label: string, index = 0) => {
      const button = [...host.querySelectorAll("button")].filter(el => el.textContent === label)[index];
      expect(button).toBeDefined();
      await act(async () => { button!.click(); await Promise.resolve(); });
    };
    const rerender = async (next: MainAccountHardLockStatus["windows"], identity = options.identity) => { await act(async () => { root!.render(<LanguageProvider><MainHardLockBanner apiBase="" identity={identity} policy={{ enabled: true, state: "blocked", windows: next }} onChanged={async () => true} /></LanguageProvider>); }); };
    await run({ host, click, writes, finish: r => finish(r), rerender });
  } finally {
    await act(async () => { root?.unmount(); });
    await win.happyDOM.close();
    for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: previous[key] });
  }
}
import type { MainAccountHardLockStatus } from "../src/hooks/useCodexAccountPool";

test.each([["short", 0], ["long", 1]] as const)("unlocks %s alone", async (kind, index) => {
  await interact([short, long], async ({ click, writes }) => { await click("Use until 100% for this window", index); expect(writes).toEqual([{ codexMainAccountHardLockUnlock: kind }]); });
});
test("unlocks both and turns protection off with separate writes", async () => {
  await interact([short, long], async ({ click, writes }) => { await click("Use until 100% for both windows"); await click("Turn off protection"); expect(writes).toEqual([{ codexMainAccountHardLockUnlock: "both" }, { codexMainAccountHardLock: false }]); });
});
test.each(["short", "long"] as const)("resumes %s override", async kind => {
  const window = { ...(kind === "short" ? short : long), state: "unlocked" as const, unlockedBy: "override" as const };
  await interact([window], async ({ host, click, writes }) => { expect(host.textContent).toContain("Using this window to 100% until"); await click("Resume protection"); expect(writes).toEqual([{ codexMainAccountHardLockResume: kind }]); });
});
test.each([400, 409])("confirms an unknown reset and displays a %s error while pending", async status => {
  await interact([{ ...short, resetAt: undefined }], async ({ host, click, writes, finish }) => {
    await click("Use until 100% for this window");
    expect(host.textContent).toContain("Lasts until the next observed reset");
    await click("Confirm");
    expect(writes).toEqual([{ codexMainAccountHardLockUnlock: "short" }]);
    expect(host.textContent).toContain("Saving");
    await act(async () => { finish(response({ error: "Usage changed; retry." }, status)); await Promise.resolve(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Usage changed; retry.");
  }, { pending: true });
});
test("renders recheck, remaining quota, credits, and suspended override", async () => {
  await interact([{ ...short, state: "reset-passed" }, { ...long, state: "unlocked", unlockedBy: "credits" }], async ({ host }) => {
    expect(host.textContent).toContain("Rechecking usage"); expect(host.textContent).toContain("Spending credits after the limit"); expect(host.textContent).toContain("Waiting for a usage reading");
  }, { overrides: [{ window: "short", expiresAt: Date.now() + 1000, suspended: true }] });
  await interact([{ ...long, state: "unlocked", unlockedBy: "use-remaining" }], async ({ host }) => { expect(host.textContent).toContain("Use remaining quota is on"); });
});
test("parses window and override data without invalid values", () => {
  const outOfRange = 8_640_000_000_000_001;
  expect(parseHardLockWindows([short, { ...long, threshold: NaN }, { ...long, resetAt: outOfRange }])).toEqual([
    short,
    { kind: long.kind, period: long.period, state: long.state, threshold: long.threshold, percent: long.percent },
  ]);
  expect(parseHardLockOverrides([
    { window: "short", expiresAt: 123, suspended: true },
    { window: "long", expiresAt: outOfRange },
    { window: "bad", expiresAt: 123 },
  ])).toEqual([{ window: "short", expiresAt: 123, suspended: true }]);
});

test("treats an out-of-range reset date as unknown and asks confirmation before unlocking", async () => {
  const outOfRange = 8_640_000_000_000_001;
  await interact([{ ...short, resetAt: outOfRange }], async ({ host, click, writes }) => {
    expect(host.textContent).toContain("reset time unknown");
    await click("Use until 100% for this window");
    expect(writes).toEqual([]);
    expect(host.textContent).toContain("Lasts until the next observed reset, at most one window length.");
  });
});

test("renders a known override expiry when the policy has no reset date", async () => {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const shortOverride = { ...short, state: "unlocked" as const, unlockedBy: "override" as const, resetAt: undefined };
  const longOverride = { ...long, state: "unlocked" as const, unlockedBy: "override" as const, resetAt: undefined };
  const date = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(tomorrow);
  await interact([shortOverride, longOverride], async ({ host }) => {
    expect(host.textContent).toContain("5-hour: Using this window to 100% until");
    expect(host.textContent).toContain(date);
    expect(host.textContent).toContain("Weekly: Waiting for a usage reading");
  }, { overrides: [{ window: "short", expiresAt: tomorrow.getTime() }] });
});

test("resumes both active overrides together", async () => {
  const overrides = [{ window: "short", expiresAt: short.resetAt }, { window: "long", expiresAt: long.resetAt }];
  await interact([{ ...short, state: "unlocked", unlockedBy: "override" }, { ...long, state: "unlocked", unlockedBy: "override" }], async ({ click, writes }) => {
    await click("Resume protection for both windows");
    expect(writes).toEqual([{ codexMainAccountHardLockResume: "both" }]);
  }, { overrides });
});

test("ready and unknown windows remain visible", async () => {
  await interact([{ ...short, state: "ready" }, { ...long, state: "unknown" }], async ({ host }) => {
    expect(host.textContent).toContain("5-hour");
    expect(host.textContent).toContain("Weekly");
    expect(host.textContent).toContain("usage unknown");
  });
});

test("monthly blocked windows use the monthly label", async () => {
  await interact([{ ...long, period: "monthly" }], async ({ host }) => { expect(host.textContent).toContain("Monthly 99% / limit 98%"); });
});

test("changing the window invalidates an unknown-reset confirmation", async () => {
  await interact([{ ...short, resetAt: undefined }], async ({ host, click, writes, rerender }) => {
    await click("Use until 100% for this window");
    expect(host.textContent).toContain("Lasts until the next observed reset");
    await rerender([{ ...short, resetAt: Date.now() + 12345 }]);
    expect(host.textContent).not.toContain("Lasts until the next observed reset");
    expect(writes).toEqual([]);
  });
});

test("a different main login invalidates an unknown-reset confirmation even with the same usage", async () => {
  await interact([{ ...short, resetAt: undefined }], async ({ host, click, writes, rerender }) => {
    await click("Use until 100% for this window");
    expect(host.textContent).toContain("Lasts until the next observed reset");
    await rerender([{ ...short, resetAt: undefined }], "pool-b:other@example.test");
    expect(host.textContent).not.toContain("Lasts until the next observed reset");
    expect(writes).toEqual([]);
  }, { identity: "pool-a:main@example.test" });
});

test("an invalidated confirmation hands focus back to a surviving control", async () => {
  await interact([{ ...short, resetAt: undefined }], async ({ host, click, rerender }) => {
    await click("Use until 100% for this window");
    expect(host.querySelector('[role="group"]')!.contains(host.ownerDocument.activeElement)).toBe(true);
    await rerender([{ ...short, resetAt: Date.now() + 12345 }]);
    const focused = host.ownerDocument.activeElement;
    expect(focused?.tagName).toBe("BUTTON");
    expect(host.contains(focused)).toBe(true);
  });
});

test("unknown-reset confirmation receives focus and cancel restores it", async () => {
  await interact([{ ...short, resetAt: undefined }], async ({ host, click }) => {
    const trigger = [...host.querySelectorAll("button")].find(b => b.textContent === "Use until 100% for this window")!;
    trigger.focus();
    await click("Use until 100% for this window");
    const group = host.querySelector('[role="group"]')!;
    expect(group.getAttribute("aria-labelledby")).toBeTruthy();
    expect(group.contains(host.ownerDocument.activeElement)).toBe(true);
    await click("Cancel");
    expect(host.ownerDocument.activeElement).toBe(trigger);
  });
});

test("successful unknown-reset confirmation restores focus", async () => {
  await interact([{ ...short, resetAt: undefined }], async ({ host, click, writes }) => {
    const trigger = [...host.querySelectorAll("button")].find(b => b.textContent === "Use until 100% for this window")!;
    await click("Use until 100% for this window");
    await click("Confirm");
    expect(writes).toEqual([{ codexMainAccountHardLockUnlock: "short" }]);
    expect(host.ownerDocument.activeElement).toBe(trigger);
  });
});

test("deadlines show dates only when outside today", () => {
  const today = new Date(); today.setHours(12, 0, 0, 0);
  const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
  const render = (resetAt: number) => renderToStaticMarkup(<LanguageProvider><MainHardLockBanner policy={{ enabled: true, state: "blocked", windows: [{ ...short, resetAt }] }} apiBase="" onChanged={async () => true} /></LanguageProvider>);
  const date = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(tomorrow);
  expect(render(today.getTime())).not.toContain(date);
  expect(render(tomorrow.getTime())).toContain(date);
});
