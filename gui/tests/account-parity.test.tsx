import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import CodexAccountPool from "../src/components/CodexAccountPool";
import { LanguageProvider } from "../src/i18n/provider";
import { acceptActionDialog, actionDialogOpen, dismissActionDialog } from "./helpers/action-dialog";

const globals = ["window", "document", "localStorage", "navigator", "HTMLElement", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let restore: () => void;
let win: Window;
let root: Root;
let host: HTMLElement;
let calls: { path: string; body?: Record<string, unknown> }[];
let reply: (path: string, body?: Record<string, unknown>) => Response | Promise<Response>;
let identity: { upstreamAccountKey: string; email: string };
let paused: boolean;
let reloadFails: boolean;

const stored = "pool.one";
const remaining = "/accounts/use-remaining";
const preserve = "/preserve-signed-in";
const policy = (enabled: boolean) => ({ ok: true, enabled, bindings: "retained", releasedPin: false,
  identityKnown: true, nextAccountId: stored, pinnedAccountId: null, affectedAccountIds: ["__main__"],
  priorityFailbackEnabled: false, nextUsesSignedInQuota: false, fallbackConsumesSignedInQuota: true });
const usage = (value: number) => ({ accountId: stored, observations: [{ observedAt: 1720000000000, source: "wham",
  windows: [{ family: "account", window: "weekly", usedPercent: value }] }], capacity: { status: "insufficient-evidence", estimates: [] } });
const button = (text: string, scope: ParentNode = host) => {
  const match = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(b =>
    b.textContent?.trim() === text || b.getAttribute("aria-label")?.startsWith(text));
  if (!match) throw new Error(`Missing button: ${text}`);
  return match;
};
const click = (node: HTMLElement) => act(async () => { node.click(); });
const answer = (yes: boolean) => act(async () => { (yes ? acceptActionDialog : dismissActionDialog)(document); });
const render = (targetKey = "one") => act(async () => {
  root.render(<LanguageProvider><CodexAccountPool apiBase="/parity" targetKey={targetKey} /></LanguageProvider>);
});
async function openMore(main = false) {
  const details = host.querySelectorAll<HTMLDetailsElement>(".acc-more")[main ? 0 : 1]!;
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new win.Event("toggle") as unknown as Event);
  });
  return details;
}
beforeEach(async () => {
  const previous = globals.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  restore = () => globals.forEach((key, i) => previous[i] ? Object.defineProperty(globalThis, key, previous[i]!) : Reflect.deleteProperty(globalThis, key));
  win = new Window({ url: "http://localhost/" });
  win.localStorage.setItem("ocx-lang", "en");
  calls = [];
  identity = { upstreamAccountKey: "one", email: "Team" };
  paused = true;
  reloadFails = false;
  reply = () => Response.json({}, { status: 404 });
  async function fetchFixture(input: string, init?: RequestInit) {
    const path = String(input).split("/api/codex-auth")[1];
    if (!path) return Response.json({});
    if (path === "/accounts" || path === "/accounts/refresh") {
      if (reloadFails) return new Response(null, { status: 503 });
      return Response.json({ accounts: ["__main__", stored].map((id, index) => ({
        id, isMain: !index, ...(index ? identity : { email: "Desktop" }), paused, hasCredential: true, quota: null,
      })) });
    }
    if (path === "/active") return Response.json({ activeCodexAccountId: null, autoSwitchThreshold: 85 });
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body });
    if (body) expect(init?.method).toBe("PUT");
    return reply(path, body);
  }
  Object.defineProperties(globalThis, Object.fromEntries(Object.entries({ window: win, document: win.document,
    navigator: win.navigator, localStorage: win.localStorage, HTMLElement: win.HTMLElement,
    fetch: fetchFixture, IS_REACT_ACT_ENVIRONMENT: true }).map(([k, value]) => [k, { configurable: true, value }])));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render();
});

afterEach(async () => {
  await act(async () => root.unmount());
  await win.happyDOM.close();
  restore();
});

test("only supported paused rows offer a guarded resume, with refusal, success and no unconditional retry", async () => {
  expect(host.textContent?.match(/Resume if healthy/g)).toHaveLength(1);
  reply = () => Response.json({ code: "resume_refused", reason: "usage_read_failed", id: stored }, { status: 409 });
  await click(button("Resume if healthy"));
  expect(calls).toEqual([{ path: "/accounts/pause", body: { id: stored, paused: false, ifHealthy: true } }]);
  expect(host.textContent).toContain("Usage could not be verified");
  reply = () => {
    paused = false;
    return Response.json({ ok: true, paused, id: stored, affectedAccountIds: [stored, "__main__"] });
  };
  await click(button("Resume if healthy"));
  expect(host.textContent).toContain("Team is available to the pool again");
  expect(host.textContent).not.toContain("Resume if healthy");
});

test("guarded resume rejects mismatched receipts and distinguishes an already active account", async () => {
  reply = () => Response.json({ ok: true, id: "different", paused: false });
  await click(button("Resume if healthy"));
  expect(host.textContent).toContain("Could not verify the resume");
  reply = () => Response.json({ ok: true, id: stored, paused: false, unchanged: true });
  await click(button("Resume if healthy"));
  expect(host.textContent).toContain("Team was already active");
});

test.each([stored, "__main__"])("remaining quota for %s is read on demand, confirmed, and reversible", async id => {
  expect(calls).toEqual([]);
  let enabled = false;
  reply = (_path, body) => {
    if (body) enabled = body.useRemainingQuota === true;
    return Response.json({ ok: true, id, useRemainingQuota: enabled, autoSwitchThreshold: enabled ? 0 : 85,
      ...(id === "__main__" ? { mainAccountHardLock: { enabled: false, state: "off", thresholds: { short: 90, long: 90 }, windows: [] } } : {}) });
  };
  const details = await openMore(id === "__main__");
  expect(calls[0]?.path).toBe(remaining + "?id=" + id);
  const toggle = () => button("Use remaining included quota", details);
  await click(toggle());
  expect(actionDialogOpen(document)).toBe(true);
  if (id === "__main__") {
    expect(document.querySelector("dialog")?.textContent).toContain("quota lock");
    expect(document.querySelector("dialog")?.textContent).toContain("sign-in slot");
    expect(details.textContent).not.toContain("Quota history");
  }
  await answer(false);
  expect(calls).toHaveLength(1);
  await click(toggle());
  await answer(true);
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  reloadFails = true;
  await click(toggle());
  expect(calls.filter(c => c.body)).toEqual([true, false].map(useRemainingQuota =>
    ({ path: remaining, body: { id, useRemainingQuota } })));
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(host.textContent).toContain("Accounts could not be loaded");
});

test("changing the logical target withdraws quota consent", async () => {
  reply = () => Response.json({ ok: true, id: stored, useRemainingQuota: false, autoSwitchThreshold: 85 });
  await click(button("Use remaining included quota", await openMore()));
  expect(actionDialogOpen(document)).toBe(true);
  await render("two");
  expect(actionDialogOpen(document)).toBe(false);
  expect(calls.filter(c => c.body)).toHaveLength(0);
});

test("preservation keeps bindings by default and never replays an uncertain release", async () => {
  let enabled = false;
  reply = (_path, body) => {
    if (body?.applyToBound) return Response.json({});
    if (body) enabled = body.enabled === true;
    return Response.json(policy(enabled));
  };
  await click(host.querySelector(".codex-auth-advanced__toggle")!);
  expect(calls[0]?.path).toBe(preserve);
  await click(button("Preserve signed-in quota"));
  expect(calls[1]).toEqual({ path: preserve, body: { enabled: true, applyToBound: false } });
  await click(button("Release existing bindings"));
  expect(document.querySelector("dialog")?.textContent).toContain("when you confirm");
  await answer(true);
  expect(host.textContent).toContain("release could not be confirmed");
  await click(button("Retry", host.querySelector(".codex-auth-advanced")!));
  expect(calls.at(-1)).toEqual({ path: preserve, body: undefined });
  await click(button("Release existing bindings"));
  await answer(false);
  expect(calls.filter(c => c.body?.applyToBound)).toHaveLength(1);
  reply = (_path, body) => Response.json(body ? { ...policy(true), bindings: "released-for-next-request", releasedPin: true } : policy(true));
  await click(button("Release existing bindings"));
  await answer(true);
  expect(host.textContent).toContain("matching pin was also removed");
  reply = () => Response.json(policy(false));
  await click(button("Preserve signed-in quota"));
  expect(calls.filter(call => call.body).at(-1)?.body).toEqual({ enabled: false, applyToBound: false });
  expect(calls.at(-1)).toEqual({ path: preserve, body: undefined });
});

test("history and pool windows are lazy reads with conflict recovery and empty states", async () => {
  reply = () => Response.json({ ok: true, id: stored, useRemainingQuota: false, autoSwitchThreshold: 85 });
  const details = await openMore();
  expect(calls).toHaveLength(1);
  reply = () => new Response(null, { status: 409 });
  await click(button("Quota history", details));
  expect(calls.at(-1)?.path).toBe("/quota/history?accountId=pool.one&limit=200");
  expect(details.textContent).toContain("Reload and try again");
  reply = () => Response.json({ ...usage(63), observations: [] });
  await click(button("Retry", details));
  expect(details.textContent).toContain("No recorded quota readings");
  reply = () => Response.json(usage(63));
  await click(button("Refresh", details));
  expect(details.textContent).toContain("63% used");
  reply = () => Response.json({ rows: [], generatedAt: Date.now(), coverage: { configured: 0, comparable: 0 },
    observed: { cyclicGapsMinutes: [] }, hypothetical: { kind: "hypothetical", executes: false, activationSemantics: "unverified", suggestedAdjacentGapMinutes: null } });
  await click(button("Pool windows"));
  expect(calls.at(-1)?.path).toBe("/quota/pool-windows");
  expect(host.textContent).toContain("No pool accounts to compare");
  expect(calls.some(c => c.body)).toBe(false);
});

test("a new roster with the same id retires in-flight quota history", async () => {
  let finish!: (value: Response) => void;
  const old = new Promise<Response>(resolve => { finish = resolve; });
  reply = () => Response.json({ ok: true, id: stored, useRemainingQuota: false, autoSwitchThreshold: 85 });
  const details = await openMore();
  reply = () => old;
  await click(button("Quota history", details));
  reply = () => Response.json(usage(12));
  await click(host.querySelector(".codex-auth-actions-row button:last-child")!);
  await act(async () => { finish(Response.json(usage(76))); });
  expect(details.textContent).toContain("12% used");
  expect(details.textContent).not.toContain("76% used");
});

test("a conflicting or inconsistent policy never becomes an off switch or a confirmed save", async () => {
  reply = () => Response.json({}, { status: 409 });
  const details = await openMore();
  expect(details.textContent).toContain("Reload and try again");
  expect(details.querySelector('[aria-label^="Use remaining"]')).toBeNull();
  reply = () => Response.json({ ok: true, id: stored, useRemainingQuota: false, autoSwitchThreshold: 80 });
  await click(button("Retry", details));
  await click(button("Use remaining included quota", details));
  await answer(true);
  expect(details.textContent).toContain("Could not confirm the change");
  expect(details.querySelector('[aria-label^="Use remaining"]')).toBeNull();
  expect(calls.filter(c => c.body)).toHaveLength(1);
});

test("pool diagnostics separate comparable observations and hypothetical spacing and reject executable suggestions", async () => {
  const payload = { generatedAt: 1720000000000, rows: [stored, "other"].map(accountId => ({ accountId, status: "comparable",
    observed: { observedAt: 1720000000000, source: "response-header", usedPercent: 53, resetAtMs: 1720003000000 } })),
    coverage: { configured: 2, comparable: 2 }, observed: { cyclicGapsMinutes: [90, 210] },
    hypothetical: { kind: "hypothetical", executes: false, activationSemantics: "unverified", suggestedAdjacentGapMinutes: 150 } };
  reply = () => Response.json(payload);
  await click(button("Pool windows"));
  expect(host.textContent).toContain("2 of 2 accounts");
  expect(host.textContent).toContain("53% used");
  expect(host.textContent).toContain("90, 210");
  expect(host.textContent).toContain("Hypothetical spacing: 150 min. No activation is scheduled.");
  payload.hypothetical.executes = true;
  await click(button("Refresh", host.querySelector(".acc-accounts:not(.acc-accounts--main)")!));
  expect(host.textContent).toContain("Could not load this data");
  expect(host.textContent).not.toContain("Hypothetical spacing");
});

test("a pending write cannot be repeated and an old target cannot report success", async () => {
  reply = () => Response.json(policy(false));
  await click(host.querySelector(".codex-auth-advanced__toggle")!);
  let settle!: (r: Response) => void;
  reply = () => new Promise(resolve => { settle = resolve; });
  await click(button("Preserve signed-in quota"));
  const toggle = button("Preserve signed-in quota");
  expect(toggle.getAttribute("aria-busy")).toBe("true");
  await click(toggle);
  expect(calls.filter(call => call.body)).toHaveLength(1);
  reply = () => Response.json(policy(false));
  await render("two");
  await act(async () => settle(Response.json(policy(true))));
  expect(button("Preserve signed-in quota").getAttribute("aria-checked")).toBe("false");
  expect(host.textContent).not.toContain("Existing bindings kept");
});

test("a roster update during save feedback reconciles the live policy and pin", async () => {
  let enabled = false;
  reply = (_path, body) => {
    if (body) enabled = body.enabled === true;
    return Response.json({ ...policy(enabled), pinnedAccountId: enabled ? null : stored });
  };
  await click(host.querySelector(".codex-auth-advanced__toggle")!);
  await click(button("Preserve signed-in quota"));
  expect(button("Preserve signed-in quota").getAttribute("aria-checked")).toBe("true");
  enabled = false;
  await click(host.querySelector(".codex-auth-actions-row button:last-child")!);
  expect(button("Preserve signed-in quota").getAttribute("aria-checked")).toBe("false");
  expect(host.textContent).toContain("Pin: Team");
  expect(host.textContent).not.toContain("Release existing bindings");
});

test.each(["Preserve signed-in quota", "Release existing bindings"])("%s retains focus through write and background reconciliation", async label => {
  let enabled = true;
  reply = () => Response.json(policy(enabled));
  await click(host.querySelector(".codex-auth-advanced__toggle")!);
  const control = button(label);
  control.focus();
  let settle!: (r: Response) => void;
  reply = (_path, body) => {
    if (!body) return new Promise(resolve => { settle = resolve; });
    enabled = body.enabled === true;
    return Response.json({ ...policy(enabled), bindings: body.applyToBound ? "released-for-next-request" : "retained" });
  };
  await click(control);
  if (actionDialogOpen(document)) await answer(true);
  expect(document.activeElement === control).toBe(true);
  expect(control.getAttribute("aria-busy")).toBe("true");
  await click(control);
  expect(actionDialogOpen(document)).toBe(false);
  expect(calls.filter(c => c.body)).toHaveLength(1);
  await act(async () => settle(Response.json(policy(enabled))));
  expect(document.activeElement === control).toBe(true);
  await click(host.querySelector(".codex-auth-actions-row button:last-child")!);
  expect(document.activeElement === control).toBe(true);
  const outside = host.querySelector<HTMLButtonElement>(".codex-auth-advanced__toggle")!;
  outside.focus();
  await act(async () => settle(Response.json(policy(enabled))));
  expect(document.activeElement === outside).toBe(true);
});

test.each(["email", "upstreamAccountKey"] as const)("guarded resume feedback expires when the slot changes %s", async field => {
  reply = () => Response.json({ code: "resume_refused", reason: "usage_read_failed" }, { status: 409 });
  await click(button("Resume if healthy"));
  const refresh = () => click(host.querySelector<HTMLButtonElement>(".codex-auth-actions-row button:last-child")!);
  await refresh();
  expect(host.textContent).toContain("Usage could not be verified");
  identity = { ...identity, [field]: "two" };
  await refresh();
  expect(host.textContent).not.toContain("Usage could not be verified");
});

test("a delayed guarded resume cannot publish a notice against a replacement in the same slot", async () => {
  let settle!: (response: Response) => void;
  reply = () => new Promise(resolve => { settle = resolve; });
  await click(button("Resume if healthy"));
  identity = { ...identity, upstreamAccountKey: "two" };
  await act(async () => settle(Response.json({ ok: true, id: stored, paused: false })));
  expect(host.textContent).not.toContain("Team is available to the pool again");
});
