/** @jsxImportSource react */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { CodexCreditItem } from "../src/components/codex-account-pool-helpers";
import { countdownTickDelay } from "../src/hooks/useCountdownNow";
import { DICTS, interpolate, type TFn } from "../src/i18n/shared";

let testWindow: Window;
let restoreGlobals: () => void;
const t: TFn = (key, vars) => interpolate(DICTS.en[key], vars);

beforeEach(() => {
  testWindow = new Window({ url: "http://localhost/" });
  const keys = ["document", "window", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  restoreGlobals = () => {
    for (const key of keys) {
      const descriptor = previous[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  };
});

afterEach(() => { restoreGlobals(); testWindow.close(); });

async function renderCredit(expiresAt: string | null, locale: "en" | "de" = "en") {
  const { createRoot } = await import("react-dom/client");
  const container = testWindow.document.createElement("div");
  const root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root.render(<CodexCreditItem index={0} grantedAt="2026-01-01T00:00:00Z" expiresAt={expiresAt} isNext={false} locale={locale}
      t={locale === "en" ? t : (key, vars) => interpolate(DICTS[locale][key], vars)} />);
  });
  return { container, root };
}

test("a non-expiring credit displays no expiry without urgency", async () => {
  const { container, root } = await renderCredit(null);
  try {
    expect(container.textContent).toContain("No expiry");
    expect(container.textContent).not.toContain("1970");
    expect(container.textContent).not.toContain("0d left");
    expect(container.querySelector(".credit-urgent")).toBeNull();
  } finally { await act(async () => { root.unmount(); }); }
});

test("a dated credit displays its expiration and the precise time remaining", async () => {
  // Two and a half days used to round up to "3d left".
  const expiresAt = new Date(Date.now() + 2.5 * 86_400_000).toISOString();
  const { container, root } = await renderCredit(expiresAt);
  try {
    expect(container.textContent).toMatch(/Expires .+ \(2 days 1[12] hr( \d+ min)? left\)/);
    expect(container.querySelector(".credit-urgent")).not.toBeNull();
  } finally { await act(async () => { root.unmount(); }); }
});

test("an expiry hours away reads in hours and minutes, not as a whole day", async () => {
  // The reported case: about three hours left read "(noch 1 Tage)".
  const expiresAt = new Date(Date.now() + 3 * 3_600_000 - 30_000).toISOString();
  const { container, root } = await renderCredit(expiresAt, "de");
  try {
    expect(container.textContent).toMatch(/\(noch 2 Std\. 59 Min\.\)/);
    expect(container.textContent).not.toContain("Tage");
  } finally { await act(async () => { root.unmount(); }); }
});

test("a single remaining day uses the singular", async () => {
  const expiresAt = new Date(Date.now() + 86_400_000 + 30 * 60_000).toISOString();
  const { container, root } = await renderCredit(expiresAt, "de");
  try {
    expect(container.textContent).toMatch(/\(noch 1 Tag\)/);
    expect(container.textContent).not.toContain("1 Tage");
  } finally { await act(async () => { root.unmount(); }); }
});

test("a passed expiry reads as expired instead of zero days left", async () => {
  const expiresAt = new Date(Date.now() - 3_600_000).toISOString();
  const { container, root } = await renderCredit(expiresAt);
  try {
    expect(container.textContent).toMatch(/Expired /);
    expect(container.textContent).not.toContain("left");
  } finally { await act(async () => { root.unmount(); }); }
});

test("the countdown ticks every second in the final minute and never skips into it", () => {
  expect(countdownTickDelay(0)).toBeNull();
  expect(countdownTickDelay(-1)).toBeNull();
  expect(countdownTickDelay(Number.NaN)).toBeNull();
  expect(countdownTickDelay(45_000)).toBe(1_000);
  expect(countdownTickDelay(61_000)).toBe(1_000);
  // 62 s left: the next read lands as the final minute starts, not 30 s later.
  expect(countdownTickDelay(62_000)).toBe(2_000);
  expect(countdownTickDelay(75_000)).toBe(15_000);
  expect(countdownTickDelay(3_600_000)).toBe(30_000);
});

test("a changed expiry is measured against a fresh clock, not the last tick", async () => {
  const start = Date.now();
  try {
    // An expired credit stops ticking, so its clock sample goes stale.
    const { container, root } = await renderCredit(new Date(start - 60_000).toISOString());
    try {
      expect(container.textContent).toContain("Expired");
      setSystemTime(new Date(start + 3_600_000));
      const renewed = new Date(start + 3_600_000 + 10_000).toISOString();
      await act(async () => {
        root.render(<CodexCreditItem index={0} grantedAt="2026-01-01T00:00:00Z" expiresAt={renewed} isNext={false} locale="en" t={t} />);
      });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      expect(container.textContent).toMatch(/\((9|10) sec left\)/);
    } finally { await act(async () => { root.unmount(); }); }
  } finally { setSystemTime(); }
});

test("a changed expiry keeps counting when the clock reads the same millisecond", async () => {
  const start = Date.now();
  try {
    setSystemTime(new Date(start));
    const { container, root } = await renderCredit(new Date(start - 60_000).toISOString());
    try {
      const renewed = new Date(start + 10_000).toISOString();
      await act(async () => {
        root.render(<CodexCreditItem index={0} grantedAt="2026-01-01T00:00:00Z" expiresAt={renewed} isNext={false} locale="en" t={t} />);
      });
      // The re-read returns the stored sample's millisecond; the next tick must still be scheduled.
      setSystemTime(new Date(start));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      setSystemTime(new Date(start + 5_000));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 1_100)); });
      expect(container.textContent).toMatch(/\([45] sec left\)/);
    } finally { await act(async () => { root.unmount(); }); }
  } finally { setSystemTime(); }
});
