import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import { act, type ReactElement } from "react";
import RemoteLink from "../src/pages/RemoteLink";
import { RemoteLinkChildQuota } from "../src/pages/RemoteLinkChildQuota";
import { LanguageProvider } from "../src/i18n/provider";
import { resetSharedQuotaClocksForTests } from "../src/quota/use-quota-clock";
import { parseChildOps, type ChildQuotaView } from "../src/remote-link-child-ops-api";
import { CHILD_ACP_QUOTA_STATUSES } from "../../src/link/child-quota-advert";
import { CHILD_QUOTA_STATUSES } from "../src/remote-link-child-ops-api";

// P16-01: the quota an ocx-child reports, under its row on the Home's Remote Link page.

let win: Window;
let root: Root | null = null;
let previous: Record<string, unknown>;
const globals = ["window", "document", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)]));
  win = new Window({ url: "http://localhost/#remote" });
  for (const [key, value] of Object.entries({ window: win, document: win.document, navigator: win.navigator, localStorage: win.localStorage, IS_REACT_ACT_ENVIRONMENT: true })) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
});
afterEach(async () => {
  try { if (root) await act(async () => { root?.unmount(); }); }
  finally {
    root = null;
    resetSharedQuotaClocksForTests();
    try { await win.happyDOM.close(); } finally { for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] }); }
  }
});

async function mount(element: ReactElement): Promise<HTMLElement> {
  const host = win.document.createElement("div");
  win.document.body.append(host);
  root = (await import("react-dom/client")).createRoot(host as unknown as Element);
  await act(async () => { root?.render(<LanguageProvider>{element}</LanguageProvider>); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  return host as unknown as HTMLElement;
}

const wire = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  provider: "antigravity", status: "ok", source: "agy_usage_json", detail: null, receivedAt: 1_796_000_000_000, ageMs: 120_000, fresh: true,
  groups: [
    { family: "gemini", name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "five_hour", remainingFraction: 0.8, resetAtMs: Date.now() + 7_200_000 }, { id: "gemini-weekly", window: "weekly", remainingFraction: 0 }] },
    { family: "other", name: "Spending cap", informational: true, buckets: [{ id: "cap", window: "other", remainingFraction: 0.45 }] },
  ], ...over });
const childBlock = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  homeVersion: "2.35.0", runningVersion: null, installedVersion: null, installKind: "ocx-child", versionSkew: "unknown", update: { route: "replant", reason: "ocx-child", observedAt: null },
  catalog: { state: "unknown", pulledAt: null, homeChangedAt: null }, codex: null, activity: { idle: true, inFlight: 0, lastDataEndAt: null }, activeJob: null, lastOperation: null, ...extra });
const view = (over: Record<string, unknown> = {}): ChildQuotaView => parseChildOps(childBlock({ acpQuota: wire(over) }))!.acpQuota!;

describe("parsing", () => {
  test("the status words are the Home's", () => { expect(CHILD_QUOTA_STATUSES).toEqual(CHILD_ACP_QUOTA_STATUSES); });

  test("absent or unreadable as a whole gives null and leaves the row's other facts", () => {
    expect(parseChildOps(childBlock())!.acpQuota).toBeNull();
    const group = { family: "gemini", name: "G", buckets: [{ id: "g", window: "weekly", remainingFraction: 0.5 }] };
    for (const bad of [wire({ status: "later" }), wire({ provider: 3 }), wire({ fresh: undefined }), wire({ groups: null }), wire({ groups: [group, { name: "x" }] }),
      wire({ groups: [{ ...group, buckets: [{ id: "g", window: "weekly", remainingFraction: 1.5 }] }] })]) {
      const row = parseChildOps(childBlock({ acpQuota: bad }))!;
      expect(row.acpQuota).toBeNull();
      expect(row.installKind).toBe("ocx-child");
    }
  });
});

describe("the block", () => {
  test("shows what is left per window, the age on the Home's clock, and an exhausted window as reached", async () => {
    const host = await mount(<RemoteLinkChildQuota quota={view()} />);
    const section = host.querySelector(".remote-link-child-quota")!;
    expect(section.getAttribute("aria-label")).toBe("Antigravity quota on this Child");
    expect(section.getAttribute("aria-live")).toBe("off");
    expect(section.textContent).toContain("Received: 2m ago");
    expect(section.textContent).not.toContain("Outdated");
    expect([...section.querySelectorAll("[role=progressbar]")].map(bar => [bar.getAttribute("aria-label"), bar.getAttribute("aria-valuetext")]))
      .toEqual([["5-hour limit", "80% left"], ["Weekly limit", "Limit reached"], ["cap", "45% left"]]);
    expect(section.textContent).toContain("Spending cap · for information only");
  });

  test("every whole percent left reads as that percent", async () => {
    const buckets = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ id: `b${from + i}`, window: "other", remainingFraction: (from + i) / 100 }));
    const host = await mount(<RemoteLinkChildQuota quota={view({ groups: [{ family: "other", name: "All", buckets: buckets(1, 100) }] })} />);
    expect([...host.querySelectorAll("[role=progressbar]")].map(bar => bar.getAttribute("aria-valuetext"))).toEqual(buckets(1, 100).map((_, i) => `${i + 1}% left`));
  });

  test("a report the Home calls old is marked, however recent the browser's clock finds it", async () => {
    const host = await mount(<RemoteLinkChildQuota quota={view({ fresh: false, ageMs: 3 * 3_600_000, receivedAt: Date.now() + 60_000 })} />);
    expect(host.textContent).toContain("Outdated");
    expect(host.textContent).toContain("Received: 3h ago");
  });

  test.each([["needs_login", "Not signed in on this Child."], ["not_eligible", "The account on this Child cannot use this service."],
    ["unavailable", "This Child could not check its quota."], ["error", "The quota check on this Child failed."]])("%s reads as a sentence, without bars", async (status, sentence) => {
    const host = await mount(<RemoteLinkChildQuota quota={view({ status, groups: [], detail: "agy <b>x</b>" })} />);
    expect(host.textContent).toContain(sentence);
    expect(host.querySelector("code")!.textContent).toBe("agy <b>x</b>");
    expect(host.querySelector("[role=progressbar]")).toBeNull();
  });

  test("an answer without limits says so", async () => {
    expect((await mount(<RemoteLinkChildQuota quota={view({ groups: [] })} />)).textContent).toContain("No limits reported.");
  });
});

test("the page asks for ?children=1 and puts the block under its own row only", async () => {
  const row = (id: string, alias: string, child: Record<string, unknown>) => ({ id, alias, direction: "hub-initiated", state: "connected", since: "now", reason: null, tunnelPort: 43110, childKind: "ephemeral",
    appliedCodexSettingsDigest: null, child });
  const paths: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input)); paths.push(url.pathname + url.search);
    if (url.pathname === "/api/link/status") return Response.json({ role: "home", listener: { state: "listening", port: 8788 }, child: null, joinAvailable: false,
      links: [row("lnk_0000000000000011", "box-one", childBlock({ acpQuota: wire() })), row("lnk_0000000000000012", "box-two", childBlock())] });
    return Response.json({}, { status: 404 });
  }) as typeof fetch;
  const host = await mount(<RemoteLink apiBase="http://fixture" diagnosticsApiBase="http://fixture" sessionReady />);
  for (let i = 0; i < 100 && !host.querySelector(".remote-link-child-quota"); i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  expect(paths).toContain("/api/link/status?children=1&routes=1");
  const rows = [...host.querySelectorAll(".remote-link-row")];
  expect(rows.map(item => item.querySelectorAll(".remote-link-child-quota").length)).toEqual([1, 0]);
  expect(rows[0]!.textContent).toContain("Gemini Models");
});
