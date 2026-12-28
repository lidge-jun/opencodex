import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { captureApiTarget, configureApiTargets, resetApiAuthFetchForTests, targetFetch } from "../src/api";
import { apiTargetIdentity, standaloneApiTargets, targetsFromMachineStatus } from "../src/api-targets";
import CodexAccountPool from "../src/components/CodexAccountPool";
import { CodexAccountResetModal } from "../src/components/codex-account-reset-modal";
import { usableResetCredits, type CodexResetCredit } from "../src/components/codex-account-pool-utils";
import { redeemResetCredit } from "../src/components/codex-account-pool-handlers";
import type { CodexAccountEntry, CodexAccountPoolController } from "../src/hooks/useCodexAccountPool";
import { LanguageProvider } from "../src/i18n/provider";
import { en } from "../src/i18n/en";
import type { TFn } from "../src/i18n/shared";

/**
 * OpenAI reset-credit picker: usable credits ordered by expiry, the earliest preselected,
 * another one choosable, and the chosen id posted only after the final confirmation.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACCOUNT_RECEIPT = "uai1_" + "a".repeat(64);
const OTHER_RECEIPT = "uai1_" + "b".repeat(64);
const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

const globals = ["document", "window", "navigator", "localStorage", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<(typeof globals)[number], unknown>;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;
let originalFetch: typeof globalThis.fetch;

type Posted = { route: string; accountId?: string; accountReceipt?: string; creditId?: string; operationId?: string };
let posts: Posted[];
let creditTraffic: { url: string; expectedTarget: string | null }[];
/** Per-account GET handlers; each returns a promise so a test can hold or reorder answers. */
let creditsFor: Record<string, (signal?: AbortSignal | null) => Promise<Response>>;
let consume: () => Promise<Response>;
let machineStatus: () => Response;

const quotaAutoRefresh = { fiveHourAvailable: false, weeklyAvailable: false, fiveHourEnabled: false, weeklyEnabled: false };
const poolAccount = (id: string, email: string): CodexAccountEntry => ({
  id, email, upstreamAccountKey: ACCOUNT_RECEIPT, isMain: false, paused: false, priority: 0, autoSwitchThresholdOverride: null,
  hasCredential: true, quota: { resetCredits: 3, updatedAt: 1 }, quotaAutoRefresh,
});

function makeController(accounts: CodexAccountEntry[]): CodexAccountPoolController {
  return {
    accounts: [
      { id: "main", email: "main@example.test", isMain: true, paused: false, priority: 0, hasCredential: true, quota: null, quotaAutoRefresh },
      ...accounts,
    ],
    activeId: null,
    loadState: "ready",
    switchingId: null,
    pauseUpdatingId: null,
    priorityUpdatingId: null,
    autoSwitchUpdatingId: null,
    creditsAfterLimitUpdatingId: null,
    pausingExhausted: false,
    activeNeedsReauth: false,
    activePinnedId: null,
    refreshing: false,
    refreshFailed: false,
    initialLoading: false,
    load: async () => true,
    switchAccount: async () => ({ ok: true, activeId: null }),
    setAccountPaused: async () => ({ ok: true }),
    setAccountPriority: async () => ({ ok: true }),
    setAccountAutoSwitchThreshold: async () => ({ ok: true }),
    setAccountCreditsAfterLimit: async () => ({ ok: true }),
    setAllCreditsAfterLimit: async () => ({ ok: true }),
    pauseExhaustedAccounts: async () => ({ ok: true, pausedCount: 0 }),
    saveAlias: async () => ({ ok: true }),
    removeAccount: async () => ({ ok: false, reason: "request" }),
    syncAfterAccountAdded: async () => ({ ok: true }),
    pauseRefresh: () => ({ __brand: "codex-pool-pause" }) as never,
    resumeRefresh: () => {},
    subscribeLoadObserver: () => () => {},
    readLastThreshold: () => undefined,
    readLastActive: () => undefined,
  };
}

/** Three usable credits served out of expiry order, plus rows the picker must not offer. */
const MIXED: CodexResetCredit[] = [
  { id: "cr-late", status: "available", reset_type: "monthly", granted_at: "2026-10-01T00:00:00Z", expires_at: inDays(20) },
  { id: "cr-none", status: "available", reset_type: "monthly", granted_at: "2026-09-01T00:00:00Z", expires_at: null },
  { id: "cr-soon", status: "available", reset_type: "monthly", granted_at: "2026-11-01T00:00:00Z", expires_at: inDays(3) },
  { id: "cr-mid", status: "available", reset_type: "monthly", granted_at: "2026-08-01T00:00:00Z", expires_at: inDays(10) },
  { id: "cr-used", status: "redeemed", reset_type: "monthly", granted_at: "2026-07-01T00:00:00Z", expires_at: inDays(1) },
];

beforeEach(() => {
  posts = [];
  creditTraffic = [];
  creditsFor = {};
  consume = async () => Response.json({ code: "reset", remaining: 2 });
  machineStatus = () => Response.json({});
  previous = Object.fromEntries(globals.map((k) => [k, Reflect.get(globalThis, k)])) as typeof previous;
  win = new Window({ url: "http://localhost/" });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
    HTMLElement: { configurable: true, value: win.HTMLElement },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  originalFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/machine/status") return machineStatus();
      const path = url.pathname.replace(/^\/api\/machine\/hub-relay/, "");
      if (path.startsWith("/api/codex-auth/reset-credits")) {
        creditTraffic.push({ url: url.href, expectedTarget: new Headers(init?.headers).get("x-opencodex-expected-target") });
      }
      if (path === "/api/codex-auth/reset-credits") {
        const handler = creditsFor[url.searchParams.get("accountId") ?? ""];
        return handler ? handler(init?.signal) : Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: [] });
      }
      if (init?.method === "POST" && path.startsWith("/api/codex-auth/reset-credits/")) {
        const route = path.slice("/api/codex-auth/reset-credits/".length);
        posts.push({ route, ...(JSON.parse(String(init.body)) as Omit<Posted, "route">) });
        return consume();
      }
      if (url.pathname === "/api/codex-auth/active") return Response.json({ activeCodexAccountId: null, pinnedAccountId: null });
      if (url.pathname.startsWith("/api/codex-auth/")) return Response.json({ accounts: [], activeCodexAccountId: null, autoSwitchThreshold: 80 });
      if (url.pathname === "/api/settings") return Response.json({ codexQuotaAutoRefresh: {} });
      return Response.json({});
    },
  });
  configureApiTargets(standaloneApiTargets(""));
  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
});

afterEach(async () => {
  if (root) {
    const current = root;
    await act(async () => { current.unmount(); });
    root = null;
  }
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  resetApiAuthFetchForTests();
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] });
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: originalFetch });
  await win.happyDOM?.close?.();
});

const settle = (ms = 20) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => { (el as HTMLElement).dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event); });
  await settle();
};
const buttonByText = (text: string) => [...host.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === text) ?? null;
const options = () => [...host.querySelectorAll<HTMLElement>('[role="radiogroup"] [role="radio"]')];
const checkedId = () => options().find((o) => o.getAttribute("aria-checked") === "true")?.dataset.codexResetCredit;

async function mountPool(accounts: CodexAccountEntry[]) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider><CodexAccountPool apiBase="" controller={makeController(accounts)} /></LanguageProvider>);
  });
  await settle(40);
}

async function openPopup(email: string, count = 3) {
  const card = [...host.querySelectorAll<HTMLElement>(".card")].find((c) => c.textContent?.includes(email));
  await click([...card?.querySelectorAll("button") ?? []].find(button => button.textContent?.includes(`Resets: ${count}`)));
}

/** Simulates the account list refreshing in the same tab: the pool remounts, the module stays. */
async function remountPool(accounts: CodexAccountEntry[]) {
  if (root) {
    const current = root;
    await act(async () => { current.unmount(); });
    root = null;
  }
  await mountPool(accounts);
}

const heldId = () => host.querySelector("[data-codex-reset-held]")?.getAttribute("data-codex-reset-held") ?? null;

test("usable credits sort by actual expiry, undated and unparseable last, ties stable, unusable rows dropped", () => {
  const now = Date.parse("2026-11-30T00:00:00Z");
  const rows: CodexResetCredit[] = [
    { id: "bad-date", granted_at: "2026-01-01T00:00:00Z", expires_at: "not a date" },
    { id: "undated", granted_at: "2026-01-01T00:00:00Z", expires_at: null },
    { id: "tie-a", granted_at: "2026-01-02T00:00:00Z", expires_at: "2026-12-10T00:00:00Z" },
    { id: "early", status: "available", granted_at: "2026-11-01T00:00:00Z", expires_at: "2026-12-01T00:00:00Z" },
    { id: "tie-b", granted_at: "2026-01-01T00:00:00Z", expires_at: "2026-12-10T00:00:00Z" },
    { id: "expired", granted_at: "2026-01-01T00:00:00Z", expires_at: "2026-11-29T00:00:00Z" },
    { id: "spent", status: "redeemed", granted_at: "2026-01-01T00:00:00Z", expires_at: "2026-12-02T00:00:00Z" },
    { granted_at: "2026-01-01T00:00:00Z", expires_at: "2026-12-03T00:00:00Z" },
  ];
  expect(usableResetCredits(rows, now).map((c) => c.id)).toEqual(["early", "tie-a", "tie-b", "bad-date", "undated"]);
});

test("choosing a non-default credit posts its id only after the final confirmation", async () => {
  creditsFor["pool-a"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  await mountPool([poolAccount("pool-a", "a@example.test")]);
  await openPopup("a@example.test");

  expect(options().map((o) => o.dataset.codexResetCredit)).toEqual(["cr-soon", "cr-mid", "cr-late", "cr-none"]);
  expect(checkedId()).toBe("cr-soon");
  expect(host.textContent).not.toContain("oldest credit is used first");

  await click(options()[2]);
  expect(checkedId()).toBe("cr-late");
  await click(buttonByText("Review reset"));
  expect(posts).toEqual([]);
  const which = host.querySelector("[data-codex-reset-confirm-which]");
  expect(which?.getAttribute("data-codex-reset-confirm-which")).toBe("cr-late");
  expect(which?.textContent).toContain("#3");
  expect(which?.textContent).toContain("monthly");
  expect(host.textContent).not.toContain("instantly reset your current rate limits");
  expect(host.textContent).toContain("Available resets: 3");

  await click(buttonByText("Redeem 1 reset"));
  expect(posts).toHaveLength(1);
  expect(posts[0]!.route).toBe("consume-confirmed");
  expect(posts[0]!.accountId).toBe("pool-a");
  expect(posts[0]!.creditId).toBe("cr-late");
  expect(posts[0]!.operationId).toMatch(UUID);
});

test("cancelling the confirmation or closing the dialog posts nothing", async () => {
  creditsFor["pool-a"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  await mountPool([poolAccount("pool-a", "a@example.test")]);
  await openPopup("a@example.test");
  await click(buttonByText("Review reset"));
  await click(buttonByText("Cancel"));
  expect(checkedId()).toBe("cr-soon");
  await click(host.querySelector('button.modal-backdrop-dismiss'));
  expect(host.querySelector("dialog")).toBeNull();
  expect(posts).toEqual([]);
});

test("a double click on the final confirmation posts once", async () => {
  creditsFor["pool-a"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  let release!: () => void;
  consume = () => new Promise((resolve) => { release = () => resolve(Response.json({ code: "reset", remaining: 2 })); });
  await mountPool([poolAccount("pool-a", "a@example.test")]);
  await openPopup("a@example.test");
  await click(buttonByText("Review reset"));
  const confirm = buttonByText("Redeem 1 reset")!;
  await act(async () => {
    confirm.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
    confirm.dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as unknown as Event);
  });
  await settle();
  expect(posts).toHaveLength(1);
  await act(async () => { release(); });
  await settle();
});

test("an in-flight selected request is persisted before dispatch", async () => {
  creditsFor["pool-flight"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  consume = () => new Promise(() => {});
  await mountPool([poolAccount("pool-flight", "flight@example.test")]);
  await openPopup("flight@example.test");
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  expect(posts).toHaveLength(1);
  const holds = JSON.parse(win.sessionStorage.getItem("ocx.codexResetCreditHolds.v1") ?? "{}");
  expect(Object.values(holds)).toEqual([expect.objectContaining({ creditId: posts[0]!.creditId, operationId: posts[0]!.operationId })]);
  await remountPool([poolAccount("pool-flight", "flight@example.test")]);
  await openPopup("flight@example.test");
  expect(heldId()).toBe(posts[0]!.creditId);
  consume = async () => Response.json({ code: "reset", remaining: 2 });
  await click(buttonByText("Retry same request"));
  expect(posts[1]).toEqual(posts[0]!);
});

test("a selected request is not dispatched when session storage cannot persist it", async () => {
  creditsFor["pool-storage"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  await mountPool([poolAccount("pool-storage", "storage@example.test")]);
  await openPopup("storage@example.test");
  await click(buttonByText("Review reset"));
  Object.defineProperty(win, "sessionStorage", { configurable: true, get: () => { throw new Error("storage denied"); } });
  await click(buttonByText("Redeem 1 reset"));
  expect(posts).toEqual([]);
  expect(host.textContent).toContain("Browser storage is unavailable. The reset request was not sent.");
});

test("an unknown outcome holds the chosen credit across close and reopen, and retries only that same request", async () => {
  creditsFor["pool-retry"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  consume = async () => new Response("upstream", { status: 502 });
  await mountPool([poolAccount("pool-retry", "r@example.test")]);
  await openPopup("r@example.test");
  await click(options()[1]);
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  expect(heldId()).toBe("cr-mid");
  expect(host.textContent).toContain("could not confirm whether the chosen credit was used");
  expect(options()).toHaveLength(0);

  await click(buttonByText("Close"));
  await openPopup("r@example.test");
  expect(posts).toHaveLength(1);
  expect(heldId()).toBe("cr-mid");
  expect(buttonByText("Review reset")).toBeNull();

  consume = async () => Response.json({ code: "reset", remaining: 2 });
  await click(buttonByText("Retry same request"));
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]!);
  expect(posts[0]).toEqual(expect.objectContaining({ route: "consume-confirmed", accountReceipt: ACCOUNT_RECEIPT, creditId: "cr-mid" }));
});

test("a held retry reports storage failure without sending another request", async () => {
  creditsFor["pool-held-storage"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  consume = async () => new Response("upstream", { status: 502 });
  await mountPool([poolAccount("pool-held-storage", "held-storage@example.test")]);
  await openPopup("held-storage@example.test");
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  expect(posts).toHaveLength(1);
  Object.defineProperty(win, "sessionStorage", { configurable: true, get: () => { throw new Error("storage denied"); } });
  await click(buttonByText("Retry same request"));
  expect(posts).toHaveLength(1);
  expect(host.textContent).toContain("Browser storage is unavailable. The reset request was not sent.");
});

test("a 404 from the targeted route is reported as unknown, held, and never retried as a generic spend", async () => {
  creditsFor["pool-404"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  consume = async () => Response.json({ error: "Not found" }, { status: 404 });
  await mountPool([poolAccount("pool-404", "nf@example.test")]);
  await openPopup("nf@example.test");
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  expect(posts.map((p) => p.route)).toEqual(["consume-confirmed"]);
  expect(host.textContent).toContain("answered HTTP 404, so it is unknown whether the chosen credit was used");
  expect(host.textContent).not.toContain("was not used");
  expect(heldId()).toBe("cr-soon");
  await click(buttonByText("Retry same request"));
  expect(posts.map((p) => p.route)).toEqual(["consume-confirmed", "consume-confirmed"]);
  expect(posts[1]).toEqual(posts[0]!);
});

test("ambiguous spend of B, then B unlisted at zero count: no spend on open, same-id retry of B, then A is choosable", async () => {
  const B = MIXED[3]!; // cr-mid
  const A = MIXED[0]!; // cr-late
  creditsFor["pool-amb"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: [A, B] });
  consume = async () => { throw new TypeError("network timeout"); };
  const withCount = (count: number) => [{ ...poolAccount("pool-amb", "amb@example.test"), quota: { resetCredits: count, updatedAt: 1 } }];
  await mountPool(withCount(3));
  await openPopup("amb@example.test");
  expect(checkedId()).toBe("cr-mid");
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  expect(heldId()).toBe("cr-mid");
  const first = posts[0]!;
  expect(first).toEqual(expect.objectContaining({ route: "consume-confirmed", accountReceipt: ACCOUNT_RECEIPT, creditId: "cr-mid" }));
  expect(first.operationId).toMatch(UUID);
  await click(buttonByText("Close"));

  // The refresh shows B gone and a zero balance; the badge still opens the pending retry.
  creditsFor["pool-amb"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: [A] });
  await remountPool(withCount(0));
  await openPopup("amb@example.test", 0);
  expect(posts).toHaveLength(1);
  expect(heldId()).toBe("cr-mid");
  expect(host.textContent).not.toContain("You don't have any reset credits.");
  expect(options()).toHaveLength(0);

  consume = async () => Response.json({ code: "reset", replayed: true });
  await click(buttonByText("Retry same request"));
  expect(posts).toEqual([first, first]);
  expect(host.querySelector("dialog")).toBeNull();

  await remountPool(withCount(1));
  await openPopup("amb@example.test", 1);
  expect(heldId()).toBeNull();
  expect(checkedId()).toBe("cr-late");
  consume = async () => Response.json({ code: "reset", remaining: 0 });
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  expect(posts).toHaveLength(3);
  expect(posts[2]).toEqual(expect.objectContaining({ route: "consume-confirmed", accountReceipt: ACCOUNT_RECEIPT, creditId: "cr-late" }));
  expect(posts[2]!.operationId).not.toBe(first.operationId);
});

test("an upstream 400 after dispatch is held, and B is retried with the same UUID", async () => {
  creditsFor["pool-u400"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  consume = async () => Response.json({ error: "Upstream error 400" }, { status: 400 });
  await mountPool([poolAccount("pool-u400", "u400@example.test")]);
  await openPopup("u400@example.test");
  await click(options()[1]);
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  expect(heldId()).toBe("cr-mid");
  await click(buttonByText("Close"));
  await openPopup("u400@example.test");
  expect(posts).toHaveLength(1);
  consume = async () => Response.json({ code: "reset", replayed: true });
  await click(buttonByText("Retry same request"));
  expect(posts).toEqual([posts[0]!, posts[0]!]);
  expect(posts[0]).toEqual(expect.objectContaining({ route: "consume-confirmed", accountReceipt: ACCOUNT_RECEIPT, creditId: "cr-mid" }));
  expect(host.querySelector("dialog")).toBeNull();
});

test("a definite no_credit ends the attempt and a pre-dispatch refusal keeps the same id", async () => {
  creditsFor["pool-def"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  consume = async () => Response.json({ code: "capacity", error: "reset_credit_ledger_capacity" }, { status: 503 });
  await mountPool([poolAccount("pool-def", "d@example.test")]);
  await openPopup("d@example.test");
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  expect(heldId()).toBeNull();
  expect(host.querySelector("[data-codex-reset-confirm-which]")?.getAttribute("data-codex-reset-confirm-which")).toBe("cr-soon");
  consume = async () => Response.json({ code: "no_credit" });
  await click(buttonByText("Redeem 1 reset"));
  expect(posts[1]).toEqual(posts[0]!);
  expect(host.querySelector("dialog")).toBeNull();
  await openPopup("d@example.test");
  expect(heldId()).toBeNull();
  expect(checkedId()).toBe("cr-soon");
});

test("a server without credit ids keeps the count-only spend and says OpenAI picks the credit", async () => {
  creditsFor["pool-a"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: [
    { granted_at: "2026-10-01T00:00:00Z", expires_at: inDays(20) },
    { granted_at: "2026-11-01T00:00:00Z", expires_at: inDays(3) },
  ] });
  await mountPool([poolAccount("pool-a", "a@example.test")]);
  await openPopup("a@example.test");
  expect(host.querySelector('[role="radiogroup"]')).toBeNull();
  expect(host.textContent).toContain("OpenAI chooses which credit is used.");
  expect(host.textContent).not.toContain("oldest credit is used first");
  await click(buttonByText("Review reset"));
  expect(host.querySelector("[data-codex-reset-confirm-which]")).toBeNull();
  expect(host.textContent).not.toContain("will be used");
  expect(host.textContent).toContain("This uses one available reset to restore eligible usage limits.");
  await click(buttonByText("Redeem 1 reset"));
  expect(posts).toEqual([{ route: "consume-confirmed", accountReceipt: ACCOUNT_RECEIPT, accountId: "pool-a" }]);
});

test("nothing can be spent while credit details load, and a late answer for another popup is ignored", async () => {
  let answerA!: () => void;
  let answerB!: () => void;
  let signalA: AbortSignal | null | undefined;
  creditsFor["pool-a"] = signal => new Promise((resolve) => {
    signalA = signal;
    answerA = () => resolve(Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: [MIXED[0]] }));
  });
  creditsFor["pool-b"] = () => new Promise((resolve) => { answerB = () => resolve(Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: [MIXED[2]] })); });
  await mountPool([poolAccount("pool-a", "a@example.test"), poolAccount("pool-b", "b@example.test")]);

  await openPopup("a@example.test");
  expect(buttonByText("Review reset")?.disabled).toBe(true);
  await click(buttonByText("Review reset"));
  expect(buttonByText("Redeem 1 reset")).toBeNull();
  await click(host.querySelector('button.modal-backdrop-dismiss'));
  expect(signalA?.aborted).toBe(true);

  await openPopup("b@example.test");
  await act(async () => { answerB(); });
  await settle();
  await act(async () => { answerA(); });
  await settle();
  expect(options().map((o) => o.dataset.codexResetCredit)).toEqual(["cr-soon"]);
  expect(host.querySelector(".card-sub")?.textContent).toContain("b@example.test");
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  expect(posts).toEqual([expect.objectContaining({ route: "consume-confirmed", accountReceipt: ACCOUNT_RECEIPT, accountId: "pool-b", creditId: "cr-soon" })]);
});

test("a sign-in that cannot spend sees why before confirming, and nothing is posted", async () => {
  creditsFor["pool-a"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED, sessionCanSpend: false });
  await mountPool([poolAccount("pool-a", "a@example.test")]);
  await openPopup("a@example.test");
  expect(host.querySelector("[data-reset-session-required]")?.textContent).toContain("ocx gui pair --origin");
  expect(buttonByText("Review reset")?.disabled).toBe(true);
  await click(buttonByText("Review reset"));
  expect(buttonByText("Redeem 1 reset")).toBeNull();
  expect(posts).toEqual([]);
});

/** Shared-modal checks. The current and the classic pool render this same component with the same props. */
const enT = (async () => (await import("../src/i18n/shared")))();
async function renderModal(props: Partial<Parameters<typeof CodexAccountResetModal>[0]>) {
  const { createRoot } = await import("react-dom/client");
  const account = poolAccount("pool-a", "a@example.test");
  const base = {
    resetPopup: account, resetConfirm: false, creditDetails: MIXED, creditDetailsLoading: false, redeeming: false, accountReceipt: ACCOUNT_RECEIPT,
    onClose: () => {}, onShowConfirm: () => {}, onCancelConfirm: () => {},
    onRedeemCredit: async () => undefined, holdScope: "modal-test",
  };
  await enT;
  const render = async (next: Partial<Parameters<typeof CodexAccountResetModal>[0]>) => {
    await act(async () => {
      root!.render(<LanguageProvider><CodexAccountResetModal {...base} {...props} {...next} /></LanguageProvider>);
    });
    await settle();
  };
  await act(async () => { root = createRoot(host); });
  await render({});
  return render;
}

test("a chosen credit that disappears blocks the spend instead of falling back to another", async () => {
  const requests: unknown[] = [];
  let confirm = false;
  const render = await renderModal({ onRedeemCredit: async (request) => { requests.push(request); return undefined; }, onShowConfirm: () => { confirm = true; } });
  await click(options()[1]);
  expect(checkedId()).toBe("cr-mid");
  await render({ creditDetails: MIXED.filter((c) => c.id !== "cr-mid") });
  expect(checkedId()).toBeUndefined();
  expect(host.textContent).toContain("The chosen credit is no longer available");
  expect(buttonByText("Review reset")?.disabled).toBe(true);
  await click(buttonByText("Review reset"));
  expect(confirm).toBe(false);

  await render({ creditDetails: MIXED.filter((c) => c.id !== "cr-mid"), resetConfirm: true });
  expect(host.querySelector("[data-codex-reset-confirm-which]")).toBeNull();
  expect(buttonByText("Redeem 1 reset")?.disabled).toBe(true);
  await click(buttonByText("Redeem 1 reset"));
  expect(requests).toEqual([]);
});

test("current and classic account pools use the shared target-bound reset dialog", async () => {
  for (const path of ["../src/components/CodexAccountPool.tsx", "../classic/src/components/CodexAccountPool.tsx"]) {
    const src = await Bun.file(new URL(path, import.meta.url)).text();
    expect(src).toContain("useRenderTargetCapture(apiBase, targetKey)");
    expect(src).toContain("useCodexResetCreditPopup(apiBase, renderCapture, targetKey, load, showActionFeedback)");
    expect(src).toContain("onOpenReset={openResetPopup}");
    expect(src).toContain("{resetDialog}");
  }
});

function setTarget(origin: string, transport: "direct" | "relay", expectedTarget = true) {
  const targets = targetsFromMachineStatus("", {
    mode: "client", connected: true, machineBase: "http://localhost",
    sharedBase: transport === "relay" ? "http://localhost/api/machine/hub-relay" : origin,
    sharedServerOrigin: origin, managementTransport: transport,
    ...(expectedTarget && { relayTargetCheck: "expected-target-v1" as const }),
    apiKeyId: "test-key", protocolVersion: 1, connectedAt: "2026-01-01", hubReachability: "online",
  });
  configureApiTargets(targets);
  return { apiBase: targets.shared.baseUrl, targetKey: apiTargetIdentity(targets).key };
}

async function renderTargetPool(target: ReturnType<typeof setTarget>, controller: CodexAccountPoolController) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root ??= createRoot(host);
    root.render(<LanguageProvider><CodexAccountPool key={target.targetKey} {...target} controller={controller} /></LanguageProvider>);
  });
  await settle();
}

test("a target switch and pool unmount abort their pending detail reads", async () => {
  const email = "cancel-read@example.test";
  const controller = makeController([poolAccount("cancel-read", email)]);
  const signals: AbortSignal[] = [];
  creditsFor["cancel-read"] = signal => new Promise(() => { if (signal) signals.push(signal); });
  await renderTargetPool(setTarget("https://a.example.test", "relay"), controller);
  await openPopup(email);
  await renderTargetPool(setTarget("https://b.example.test", "relay"), controller);
  expect(signals.map(signal => signal.aborted)).toEqual([true]);
  await openPopup(email);
  await act(async () => { root!.unmount(); root = null; });
  expect(signals.map(signal => signal.aborted)).toEqual([true, true]);
  expect(posts).toEqual([]);
});

for (const identified of [true, false]) {
  test(`a relay re-pair before confirmation refuses a stale ${identified ? "chosen" : "count-only"} spend`, async () => {
    const email = "relay@example.test";
    const controller = makeController([poolAccount("pool-relay", email)]);
    creditsFor["pool-relay"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: identified ? MIXED : NO_IDS });
    const first = setTarget("https://a.example.test", "relay");
    await renderTargetPool(first, controller);
    await openPopup(email);
    await click(buttonByText("Review reset"));

    // Discovery can switch before the shell rerenders its account surface.
    const second = setTarget("https://b.example.test", "relay");
    await click(buttonByText("Redeem 1 reset"));
    expect(posts).toEqual([]);
    await renderTargetPool(second, controller);
    expect(host.querySelector("dialog")).toBeNull();

    await openPopup(email);
    if (identified) await click(options()[1]);
    await click(buttonByText("Review reset"));
    await click(buttonByText("Redeem 1 reset"));
    expect(posts).toEqual([identified
      ? expect.objectContaining({ route: "consume-confirmed", accountReceipt: ACCOUNT_RECEIPT, accountId: "pool-relay", creditId: "cr-mid", operationId: expect.stringMatching(UUID) })
      : { route: "consume-confirmed", accountReceipt: ACCOUNT_RECEIPT, accountId: "pool-relay" }]);
    expect(creditTraffic.map((r) => r.expectedTarget)).toEqual([first.targetKey, second.targetKey, second.targetKey]);
  });
}

test("a late detail response cannot enable a stale dialog during the relay render gap", async () => {
  const email = "late-read@example.test";
  let release!: () => void;
  creditsFor["pool-late-read"] = () => new Promise((resolve) => {
    release = () => resolve(Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED }));
  });
  const controller = makeController([poolAccount("pool-late-read", email)]);
  await renderTargetPool(setTarget("https://a.example.test", "relay"), controller);
  await openPopup(email);
  setTarget("https://b.example.test", "relay");
  await act(async () => { release(); });
  await settle();
  expect(buttonByText("Review reset")?.disabled).toBe(true);
  expect(options()).toHaveLength(0);
  expect(posts).toEqual([]);
});

test("an older relay cannot read credit details, and a same-hub downgrade cannot spend from a reviewed list", async () => {
  const email = "legacy-relay@example.test";
  const origin = "https://a.example.test";
  const controller = makeController([poolAccount("pool-legacy-relay", email)]);
  creditsFor["pool-legacy-relay"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  const old = setTarget(origin, "relay", false);
  await renderTargetPool(old, controller);
  await openPopup(email);
  expect(host.textContent).toContain(en["codexAuth.resetCreditRelayUpgrade"]);
  expect(creditTraffic).toEqual([]);

  await renderTargetPool(setTarget(origin, "relay"), controller);
  await openPopup(email);
  await click(buttonByText("Review reset"));
  setTarget(origin, "relay", false);
  await click(buttonByText("Redeem 1 reset"));
  expect(posts).toEqual([]);
  expect(creditTraffic.map(r => r.expectedTarget)).toEqual([origin]);
  expect(host.querySelector("dialog")).toBeNull();
});

test("a detail response received after a same-hub capability downgrade cannot enable a spend", async () => {
  const email = "downgrade-read@example.test";
  const origin = "https://a.example.test";
  let release!: () => void;
  creditsFor["pool-downgrade-read"] = () => new Promise(resolve => { release = () => resolve(Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED })); });
  await renderTargetPool(setTarget(origin, "relay"), makeController([poolAccount("pool-downgrade-read", email)]));
  await openPopup(email);
  setTarget(origin, "relay", false);
  await act(async () => { release(); });
  await settle();
  expect(options()).toHaveLength(0);
  expect(buttonByText("Review reset")?.disabled).toBe(true);
  expect(posts).toEqual([]);
});

test("an old relay-URL hold has no proven hub and cannot be retried or replaced", async () => {
  const email = "legacy-hold@example.test";
  const account = poolAccount("pool-legacy-hold", email);
  const target = setTarget("https://a.example.test", "relay");
  const key = JSON.stringify([target.apiBase, account.id]);
  const operationId = crypto.randomUUID();
  const stored = JSON.stringify({ [key]: { creditId: "cr-mid", operationId } });
  win.sessionStorage.setItem("ocx.codexResetCreditHolds.v1", stored);
  await renderTargetPool(target, makeController([account]));
  await openPopup(email);
  expect(host.querySelector("dialog")?.textContent).toContain(operationId);
  expect(host.querySelector("dialog")?.textContent).toContain("cr-mid");
  const guide = host.querySelector("dialog a")?.getAttribute("href");
  expect(guide).toContain("/reference/management-api/#");
  expect(guide).not.toContain(operationId);
  expect(guide).not.toContain("cr-mid");
  expect(buttonByText("Retry same request")).toBeNull();
  expect(creditTraffic).toEqual([]);
  expect(win.sessionStorage.getItem("ocx.codexResetCreditHolds.v1")).toBe(stored);
  const controller = makeController([account]);
  await renderTargetPool(setTarget(target.targetKey, "direct"), controller);
  await openPopup(email);
  expect(host.querySelector("dialog")?.textContent).toContain(operationId);
  expect(creditTraffic).toEqual([]);
  expect(win.sessionStorage.getItem("ocx.codexResetCreditHolds.v1")).toBe(stored);
});

test("a refused retry preserves the original held credit across a same-target reopen", async () => {
  const email = "retry-guard@example.test";
  const target = setTarget("https://a.example.test", "relay");
  const controller = makeController([poolAccount("pool-guard", email)]);
  creditsFor["pool-guard"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  consume = async () => new Response(null, { status: 502 });
  await renderTargetPool(target, controller);
  await openPopup(email);
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  setTarget("https://b.example.test", "relay");
  await click(buttonByText("Retry same request"));
  expect(posts).toHaveLength(1);
  expect(heldId()).toBe("cr-soon");
  await renderTargetPool(setTarget("https://b.example.test", "relay"), controller);
  await renderTargetPool(setTarget("https://a.example.test", "relay"), controller);
  await openPopup(email);
  expect(heldId()).toBe("cr-soon");
  consume = async () => Response.json({ code: "reset", remaining: 2 });
  await click(buttonByText("Retry same request"));
  expect(posts).toEqual([posts[0]!, posts[0]!]);
});

test("a late direct-target spend cannot refresh or close a replacement dialog for the same account id", async () => {
  const email = "direct@example.test";
  const controller = makeController([poolAccount("pool-direct", email)]);
  const refreshes: boolean[] = [];
  controller.load = async (refresh) => { if (refresh) refreshes.push(refresh); return true; };
  creditsFor["pool-direct"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  let release!: () => void;
  consume = () => new Promise((resolve) => { release = () => resolve(Response.json({ code: "reset", remaining: 2 })); });
  const first = setTarget("https://a.example.test", "direct");
  await renderTargetPool(first, controller);
  await openPopup(email);
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  const second = setTarget("https://b.example.test", "direct");
  await renderTargetPool(second, controller);
  await openPopup(email);
  await act(async () => { release(); });
  await settle();
  expect(refreshes).toEqual([]);
  expect(checkedId()).toBe("cr-soon");
  expect(heldId()).toBeNull();
  expect(posts).toHaveLength(1);
  expect(creditTraffic.map((r) => new URL(r.url).origin)).toEqual([first.targetKey, first.targetKey, second.targetKey]);
});

test("closing and reopening before settlement keeps the original request recoverable without settling the new opening", async () => {
  const email = "reopen@example.test";
  creditsFor["pool-reopen"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  let release!: () => void;
  consume = () => new Promise((resolve) => { release = () => resolve(Response.json({ code: "reset" })); });
  await mountPool([poolAccount("pool-reopen", email)]);
  await openPopup(email);
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  await click(buttonByText("Close"));
  await openPopup(email);
  await act(async () => { release(); });
  await settle();
  expect(heldId()).toBe("cr-soon");
  expect(posts).toHaveLength(1);
  consume = async () => Response.json({ code: "already_redeemed" });
  await click(buttonByText("Retry same request"));
  expect(posts).toEqual([posts[0]!, posts[0]!]);
  expect(host.querySelector("dialog")).toBeNull();
});

test("a count-only spend stays locked across reopen and releases only its original target and account", async () => {
  const email = "count-reopen@example.test";
  const controller = makeController([poolAccount("pool-count-reopen", email)]);
  const refreshes: boolean[] = [];
  controller.load = async (refresh) => { if (refresh) refreshes.push(refresh); return true; };
  creditsFor["pool-count-reopen"] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: NO_IDS });
  let release!: () => void;
  consume = () => new Promise(resolve => { release = () => resolve(Response.json({ code: "reset", remaining: 2 })); });
  const first = setTarget("https://a.example.test", "relay");
  await renderTargetPool(first, controller);
  await openPopup(email);
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  await click(host.querySelector("button.modal-backdrop-dismiss"));
  await openPopup(email);
  expect(buttonByText("Review reset")?.disabled).toBe(true);
  await click(buttonByText("Review reset"));
  expect(posts).toEqual([{ route: "consume-confirmed", accountReceipt: ACCOUNT_RECEIPT, accountId: "pool-count-reopen" }]);

  await renderTargetPool(setTarget("https://b.example.test", "relay"), controller);
  await openPopup(email);
  await click(buttonByText("Review reset"));
  await act(async () => { release(); });
  await settle();
  expect(buttonByText("Redeem 1 reset")?.disabled).toBe(false);
  expect(refreshes).toEqual([]);

  await renderTargetPool(setTarget(first.targetKey, "relay"), controller);
  await openPopup(email);
  await click(buttonByText("Review reset"));
  consume = async () => Response.json({ code: "reset", remaining: 1 });
  await click(buttonByText("Redeem 1 reset"));
  expect(posts).toEqual([posts[0]!, posts[0]!]);
  expect(creditTraffic.filter(r => r.url.endsWith("/consume-confirmed")).map(r => r.expectedTarget))
    .toEqual([first.targetKey, first.targetKey]);
});

const NO_IDS = MIXED.map(({ id: _id, ...credit }) => credit);

test("returning to a remounted relay pool waits for its pending count-only POST before reading inventory", async () => {
  const account = poolAccount("pool-roundtrip", "roundtrip@example.test");
  const controller = makeController([account]);
  const a = "https://a.example.test", b = "https://b.example.test";
  const refreshes: boolean[] = [];
  controller.load = async refresh => { if (refresh) refreshes.push(true); return true; };
  creditsFor[account.id] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: NO_IDS });
  let release!: () => void;
  consume = () => new Promise(resolve => { release = () => resolve(Response.json({ code: "reset" })); });
  await renderTargetPool(setTarget(a, "relay"), controller);
  await openPopup(account.email!);
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  await renderTargetPool(setTarget(b, "relay"), controller);
  await openPopup(account.email!);
  expect(buttonByText("Review reset")?.disabled).toBe(false);
  await renderTargetPool(setTarget(a, "relay"), controller);
  await openPopup(account.email!);
  expect(buttonByText("Review reset")?.disabled).toBe(true);
  expect(creditTraffic.map(r => r.expectedTarget)).toEqual([a, a, b]);
  await click(buttonByText("Review reset"));
  expect(posts).toHaveLength(1);
  creditsFor[account.id] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  await act(async () => { release(); });
  await settle();
  expect(creditTraffic.map(r => r.expectedTarget)).toEqual([a, a, b, a]);
  expect(checkedId()).toBe("cr-soon");
  expect(refreshes).toEqual([]);
  expect(host.textContent).not.toContain(en["codexAuth.resetSuccessGeneric"]);
});

test("a dismissed count-only spend refreshes and reports once while a new opening waits for fresh inventory", async () => {
  const account = poolAccount("pool-dismissed", "dismissed@example.test");
  const controller = makeController([account]);
  let reads = 0, refreshes = 0;
  creditsFor[account.id] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: ++reads === 1 ? NO_IDS : MIXED });
  let finishPost!: () => void, finishRefresh!: () => void;
  consume = () => new Promise(resolve => { finishPost = () => resolve(Response.json({ code: "reset", remaining: 2 })); });
  controller.load = async refresh => {
    if (refresh) { refreshes++; await new Promise<void>(resolve => { finishRefresh = resolve; }); }
    return true;
  };
  await renderTargetPool(setTarget("https://a.example.test", "direct"), controller);
  await openPopup(account.email!);
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  await click(host.querySelector("button.modal-backdrop-dismiss"));
  await openPopup(account.email!);
  await act(async () => { finishPost(); });
  await settle();
  expect(buttonByText("Review reset")?.disabled).toBe(true);
  expect([reads, refreshes]).toEqual([1, 1]);
  await act(async () => { finishRefresh(); });
  await settle();
  expect([reads, refreshes]).toEqual([2, 1]);
  expect((host.textContent ?? "").match(/Rate limits reset!/g)).toHaveLength(1);
  expect(checkedId()).toBe("cr-soon");
  expect(buttonByText("Review reset")?.disabled).toBe(false);
  expect(posts).toHaveLength(1);
});

test("a same-hub downgrade during a chosen POST releases the mounted retry without refreshing or closing", async () => {
  const account = poolAccount("pool-downgrade-post", "downgraded@example.test");
  const controller = makeController([account]);
  let refreshes = 0;
  controller.load = async refresh => { if (refresh) refreshes++; return true; };
  creditsFor[account.id] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  let release!: () => void;
  consume = () => new Promise(resolve => { release = () => resolve(Response.json({ code: "reset" })); });
  const a = "https://a.example.test";
  await renderTargetPool(setTarget(a, "relay"), controller);
  await openPopup(account.email!);
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  setTarget(a, "relay", false);
  await act(async () => { release(); });
  await settle();
  expect(refreshes).toBe(0);
  expect(host.textContent).not.toContain(en["codexAuth.resetSuccessGeneric"]);
  setTarget(a, "relay");
  expect(buttonByText("Retry same request")?.disabled).toBe(false);
  consume = async () => Response.json({ code: "already_redeemed" });
  await click(buttonByText("Retry same request"));
  expect(posts).toEqual([posts[0]!, posts[0]!]);
});

test("inventory without the displayed account's verified receipt permits neither kind of spend", async () => {
  const account = poolAccount("pool-unverified", "unverified@example.test");
  await mountPool([account]);
  for (const [accountReceipt, credits] of [[undefined, MIXED], ["bad", MIXED], [OTHER_RECEIPT, NO_IDS]] as const) {
    creditsFor[account.id] = async () => Response.json({ accountReceipt, credits });
    await openPopup(account.email!);
    expect(host.textContent).toContain(en["codexAuth.resetCreditAccountUnverified"]);
    expect(buttonByText("Review reset")?.disabled).toBe(true);
    expect(options()).toHaveLength(0);
    await click(host.querySelector("button.modal-backdrop-dismiss"));
  }
  expect(creditTraffic.every(r => new URL(r.url).searchParams.get("confirmAccount") === "1")).toBe(true);
  expect(posts).toHaveLength(0);
});

test("an unresolved chosen operation cannot be rebound to another login or retried without its original receipt", async () => {
  const account = poolAccount("main", "native@example.test");
  const original = { ...account, isMain: true };
  const controller = makeController([]);
  controller.accounts = [original];
  const target = setTarget("https://a.example.test", "direct");
  creditsFor.__main__ = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  consume = async () => new Response(null, { status: 502 });
  await renderTargetPool(target, controller);
  await openPopup(account.email!);
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  const key = JSON.stringify([target.targetKey, "__main__"]);
  const storage = () => JSON.parse(win.sessionStorage.getItem("ocx.codexResetCreditHolds.v1")!);
  expect(storage()[key].accountReceipt).toBe(ACCOUNT_RECEIPT);
  await click(buttonByText("Close"));
  creditsFor.__main__ = async () => Response.json({ accountReceipt: OTHER_RECEIPT, credits: MIXED });
  await openPopup(account.email!);
  expect(host.querySelector("dialog")?.textContent).toContain(posts[0]!.operationId!);
  expect(buttonByText("Retry same request")).toBeNull();
  expect(posts).toHaveLength(1);
  expect(storage()[key].accountReceipt).toBe(ACCOUNT_RECEIPT);
  await click(buttonByText("Close"));

  const b = setTarget("https://b.example.test", "direct");
  const old = { creditId: "legacy-credit", operationId: crypto.randomUUID() };
  win.sessionStorage.setItem("ocx.codexResetCreditHolds.v1", JSON.stringify({ [JSON.stringify([b.targetKey, "__main__"])]: old }));
  await renderTargetPool(b, controller);
  const before = creditTraffic.length;
  await openPopup(account.email!);
  expect(host.querySelector("dialog")?.textContent).toContain(old.operationId);
  expect(buttonByText("Retry same request")).toBeNull();
  expect(creditTraffic).toHaveLength(before);
});

for (const selected of [true, false]) {
  test(`a changed account retires the ${selected ? "chosen" : "count-only"} confirmation and requires a new review`, async () => {
    const account = poolAccount("pool-changed", "changed@example.test");
    const controller = makeController([account]);
    const target = setTarget("https://a.example.test", "direct");
    let reads = 0, refreshes = 0;
    controller.load = async refresh => { if (refresh) refreshes++; return true; };
    creditsFor[account.id] = async () => Response.json({
      accountReceipt: ++reads === 1 ? ACCOUNT_RECEIPT : OTHER_RECEIPT, credits: selected ? MIXED : NO_IDS,
    });
    consume = async () => Response.json({ code: "account_changed" }, { status: 409 });
    await renderTargetPool(target, controller);
    await openPopup(account.email!);
    await click(buttonByText("Review reset"));
    await click(buttonByText("Redeem 1 reset"));
    expect(host.querySelector("dialog")).toBeNull();
    expect(host.textContent).toContain(en["codexAuth.resetCreditAccountUnverified"]);
    expect([reads, refreshes, posts.length]).toEqual([1, 1, 1]);

    await renderTargetPool(target, makeController([{ ...account, upstreamAccountKey: OTHER_RECEIPT }]));
    await openPopup(account.email!);
    expect(heldId()).toBeNull();
    expect(buttonByText("Redeem 1 reset")).toBeNull();
    await click(buttonByText("Review reset"));
    expect(posts).toHaveLength(1);
    consume = async () => Response.json({ code: "reset" });
    await click(buttonByText("Redeem 1 reset"));
    expect(reads).toBe(2);
    expect(posts.map(p => p.accountReceipt)).toEqual([ACCOUNT_RECEIPT, OTHER_RECEIPT]);
  });
}

test("a changed account while retrying preserves the earlier unresolved credit and operation id", async () => {
  const account = poolAccount("pool-changed-retry", "retry@example.test");
  creditsFor[account.id] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  consume = async () => new Response(null, { status: 502 });
  await mountPool([account]);
  await openPopup(account.email!);
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  const stored = win.sessionStorage.getItem("ocx.codexResetCreditHolds.v1");
  expect(stored).toContain(posts[0]!.operationId!);
  consume = async () => Response.json({ code: "account_changed" }, { status: 409 });
  await click(buttonByText("Retry same request"));
  expect(host.querySelector("dialog")).toBeNull();
  expect(win.sessionStorage.getItem("ocx.codexResetCreditHolds.v1")).toBe(stored);
  expect(posts).toEqual([posts[0]!, posts[0]!]);
});

test("a late account change refreshes the same pool without closing another account's confirmation", async () => {
  const a = poolAccount("pool-changed-a", "a@example.test");
  const b = poolAccount("pool-changed-b", "b@example.test");
  const controller = makeController([a, b]);
  let refreshes = 0;
  controller.load = async refresh => { if (refresh) refreshes++; return true; };
  creditsFor[a.id] = creditsFor[b.id] = async () => Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: MIXED });
  let release!: () => void;
  consume = () => new Promise(resolve => { release = () => resolve(Response.json({ code: "account_changed" }, { status: 409 })); });
  await renderTargetPool(setTarget("https://a.example.test", "direct"), controller);
  await openPopup(a.email!);
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  await click(buttonByText("Close"));
  await openPopup(b.email!);
  await click(buttonByText("Review reset"));
  await act(async () => { release(); });
  await settle();
  expect(buttonByText("Redeem 1 reset")?.disabled).toBe(false);
  expect(host.textContent).not.toContain(en["codexAuth.resetCreditAccountUnverified"]);
  expect(refreshes).toBe(1);
  expect(posts).toHaveLength(1);
});

test("the post-settlement inventory's zero available count retires the last count-only credit", async () => {
  const account = poolAccount("pool-last", "last@example.test");
  let reads = 0;
  creditsFor[account.id] = async () => {
    const first = ++reads === 1;
    return Response.json({ accountReceipt: ACCOUNT_RECEIPT, credits: first ? NO_IDS : [], available_count: first ? 1 : 0 });
  };
  let release!: () => void;
  consume = () => new Promise(resolve => { release = () => resolve(Response.json({ code: "reset", remaining: 0 })); });
  await mountPool([account]);
  await openPopup(account.email!);
  expect(host.querySelector("dialog")?.textContent).toContain("Available resets: 1");
  await click(buttonByText("Review reset"));
  await click(buttonByText("Redeem 1 reset"));
  await click(host.querySelector("button.modal-backdrop-dismiss"));
  await openPopup(account.email!);
  expect(buttonByText("Review reset")?.disabled).toBe(true);
  await act(async () => { release(); });
  await settle();
  expect(host.querySelector("dialog")?.textContent).toContain(en["codexAuth.noResetCredits"]);
  expect(buttonByText("Review reset")).toBeNull();
  expect([reads, posts.length]).toEqual([2, 1]);
});

test("a credit-aware confirmation never degrades to the count-only spend when every id disappears", async () => {
  const requests: unknown[] = [];
  let confirm = false;
  const props = { onRedeemCredit: async (request: unknown) => { requests.push(request); return undefined; }, onShowConfirm: () => { confirm = true; } };
  const render = await renderModal(props);
  // The default (earliest) credit is the one reviewed: nothing was clicked in the list.
  await click(buttonByText("Review reset"));
  expect(confirm).toBe(true);
  await render({ ...props, resetConfirm: true });
  expect(host.querySelector("[data-codex-reset-confirm-which]")?.getAttribute("data-codex-reset-confirm-which")).toBe("cr-soon");

  // The rows come back without ids (or with none at all) before the final click.
  for (const creditDetails of [NO_IDS, []]) {
    await render({ ...props, resetConfirm: true, creditDetails });
    expect(host.querySelector("[data-codex-reset-confirm-which]")).toBeNull();
    expect(host.textContent).not.toContain("OpenAI chooses which credit is used.");
    expect(host.textContent).toContain("The chosen credit is no longer available");
    expect(buttonByText("Redeem 1 reset")?.disabled).toBe(true);
    await click(buttonByText("Redeem 1 reset"));
  }
  expect(requests).toEqual([]);
});

test("a pinned default is not swapped for another credit when it disappears", async () => {
  const requests: unknown[] = [];
  const props = { onRedeemCredit: async (request: unknown) => { requests.push(request); return undefined; } };
  const render = await renderModal(props);
  await click(buttonByText("Review reset"));
  await render({ ...props, resetConfirm: true, creditDetails: MIXED.filter((c) => c.id !== "cr-soon") });
  expect(host.querySelector("[data-codex-reset-confirm-which]")).toBeNull();
  expect(buttonByText("Redeem 1 reset")?.disabled).toBe(true);
  await click(buttonByText("Redeem 1 reset"));
  expect(requests).toEqual([]);
});

test("a failed detail read spends nothing, while a successful id-less read keeps the explicit count-only spend", async () => {
  const requests: unknown[] = [];
  const props = { onRedeemCredit: async (request: unknown) => { requests.push(request); return undefined; } };
  const render = await renderModal({ ...props, creditDetails: null });
  expect(host.textContent).toContain("Credit details could not be loaded.");
  expect(buttonByText("Review reset")?.disabled).toBe(true);
  await render({ ...props, creditDetails: null, resetConfirm: true });
  expect(buttonByText("Redeem 1 reset")?.disabled).toBe(true);
  await click(buttonByText("Redeem 1 reset"));
  expect(requests).toEqual([]);

  // A fresh dialog whose first answer is a successful list without ids.
  await act(async () => { root!.unmount(); });
  root = null;
  const fresh = await renderModal({ ...props, creditDetails: NO_IDS });
  expect(host.querySelector('[role="radiogroup"]')).toBeNull();
  expect(host.textContent).toContain("OpenAI chooses which credit is used.");
  expect(host.textContent).not.toContain("Next to use");
  expect(host.querySelectorAll(".credit-item")).toHaveLength(4);
  expect(buttonByText("Review reset")?.disabled).toBe(false);
  await fresh({ ...props, creditDetails: NO_IDS, resetConfirm: true });
  expect(host.querySelector("[data-codex-reset-confirm-which]")).toBeNull();
  expect(host.textContent).toContain("OpenAI chooses which credit is used.");
  await click(buttonByText("Redeem 1 reset"));
  expect(requests).toEqual([undefined]);
});

test("redeemResetCredit sends both count-only and selected requests to the receipt-enforcing route", async () => {
  const t = ((key: string) => key) as TFn;
  consume = async () => Response.json({ code: "reset" });
  await redeemResetCredit("", "acct-1", t, async () => true, undefined, fetch, ACCOUNT_RECEIPT);
  await redeemResetCredit("", "acct-1", t, async () => true, { creditId: "cr-1", operationId: "op-1" }, fetch, ACCOUNT_RECEIPT);
  expect(posts).toEqual([
    { route: "consume-confirmed", accountReceipt: ACCOUNT_RECEIPT, accountId: "acct-1" },
    { route: "consume-confirmed", accountReceipt: ACCOUNT_RECEIPT, accountId: "acct-1", creditId: "cr-1", operationId: "op-1" },
  ]);
});

test("redeemResetCredit classifies chosen-credit answers as settled, unknown or rejected", async () => {
  const t = ((key: string) => key) as TFn;
  const request = { creditId: "cr-1", operationId: "op-1" };
  const cases: [() => Promise<Response>, string, string | undefined][] = [
    [async () => Response.json({ code: "reset", remaining: 1 }), "settled", "codexAuth.resetSuccess"],
    [async () => Response.json({ code: "no_credit" }), "settled", "codexAuth.resetNoCredit"],
    [async () => Response.json({ code: "unknown" }), "unknown", undefined],
    [async () => Response.json({ error: "Upstream error 500" }, { status: 500 }), "unknown", undefined],
    [async () => Response.json({ error: "Upstream error 404" }, { status: 404 }), "unknown", "codexAuth.resetSelectedUnsupported"],
    [async () => { throw new TypeError("timeout"); }, "unknown", undefined],
    [async () => Response.json({ code: "target_conflict" }, { status: 409 }), "settled", "codexAuth.resetCreditConflict"],
    [async () => Response.json({ code: "server_busy" }, { status: 503 }), "rejected", "codexAuth.resetError"],
    [async () => Response.json({ error: "target_check_unavailable" }, { status: 503 }), "unknown", undefined],
    [async () => Response.json({ error: "Invalid creditId format" }, { status: 400 }), "rejected", "codexAuth.resetError"],
    [async () => Response.json({ error: "Upstream error 400" }, { status: 400 }), "unknown", undefined],
    [async () => new Response("bad request", { status: 400 }), "unknown", undefined],
    [async () => Response.json({ error: { code: "session_required" } }, { status: 403 }), "rejected", "resetSession.required"],
    [async () => Response.json({ error: "Upstream error 403" }, { status: 403 }), "unknown", undefined],
  ];
  for (const [answer, attempt, toast] of cases) {
    consume = answer;
    const result = await redeemResetCredit("", "acct-1", t, async () => true, request, fetch, ACCOUNT_RECEIPT);
    expect([result.attempt, result.toast]).toEqual([attempt, toast]);
  }
  expect(new Set(posts.map((p) => p.route))).toEqual(new Set(["consume-confirmed"]));
});

test("redeemResetCredit uses its target-bound fetch and rejects a target change before dispatch", async () => {
  const t = ((key: string) => key) as TFn;
  const requests: string[] = [];
  const result = await redeemResetCredit("/relay", "acct-1", t, async () => true,
    { creditId: "cr-1", operationId: "op-1" }, async (input) => {
      requests.push(String(input));
      return Response.json({ error: "target_changed" }, { status: 409 });
    }, ACCOUNT_RECEIPT);
  expect(requests).toEqual(["/relay/api/codex-auth/reset-credits/consume-confirmed"]);
  expect(result).toEqual({ ok: false, attempt: "rejected", toast: "codexAuth.resetError" });
  expect(posts).toEqual([]);
});

test("an unavailable local target preflight is a definite refusal before dispatch", async () => {
  const target = setTarget("https://a.example.test", "relay", false);
  const capture = captureApiTarget();
  machineStatus = () => new Response(null, { status: 503 });
  const result = await redeemResetCredit(target.apiBase, "pool-preflight", ((key: string) => key) as TFn,
    async () => true, { creditId: "cr-1", operationId: "op-1" }, (input, init) => targetFetch(capture, input, init), ACCOUNT_RECEIPT);
  expect(result.attempt).toBe("rejected");
  expect(creditTraffic).toEqual([]);
});
