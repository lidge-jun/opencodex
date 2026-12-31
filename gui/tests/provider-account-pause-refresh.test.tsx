import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act, useLayoutEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useProviderAccountPools, type OAuthAccount } from "../src/hooks/useProviderAccountPools";
import { beginAffinityResetOperation, clearAffinityResetRetry, rememberAffinityResetRetry } from "../src/provider-affinity-reset-retries";
import * as dialogs from "../src/action-dialogs";

// A pause is persisted by the PUT alone. Everything after it is a follow-up read, and its
// failure must never be reported as a failed pause (the operator would retry a saved change).

let dom: DomHarness;
let root: Root | null = null;
let pools: ReturnType<typeof useProviderAccountPools>;
let notices: Array<{ key: string; ok: boolean }>;
let respond: (url: string, init?: RequestInit) => Promise<Response>;
let fetchOauth: () => Promise<void>;
let fetchConfig: () => Promise<void>;
let fetchProviderQuotas: (refresh?: boolean) => Promise<void>;

const row = (id: string, active: boolean, paused = false): OAuthAccount => ({ id, email: `${id}@example.test`, active, paused });
function clearFixtureRetry(server: string) {
  clearAffinityResetRetry(server, "fixture");
  beginAffinityResetOperation(server, "fixture")(() => undefined, true, { kind: "confirmed" });
}

function Harness({ apiBase = "/pause-hook" }: { apiBase?: string }) {
  const aliveRef = useRef(true);
  const current = useProviderAccountPools({ apiBase, config: null, aliveRef, t: key => key,
    oauthStatus: {}, notify: (key: string, ok: boolean) => { notices.push({ key, ok }); },
    fetchConfig: () => fetchConfig(), fetchOauth: () => fetchOauth(), fetchProviderQuotas: refresh => fetchProviderQuotas(refresh),
    codexActiveNeedsReauth: false });
  useLayoutEffect(() => { pools = current; }, [current]);
  return null;
}

beforeEach(async () => {
  clearFixtureRetry("/pause-hook");
  clearFixtureRetry("/other-server");
  dom = installDom({ url: "http://localhost", omit: ["localStorage"], saveGlobals: ["fetch"] });
  const win = dom.window;
  dom.setFetch(((input: RequestInfo | URL, init?: RequestInit) => respond(String(input), init)) as typeof fetch);
  notices = [];
  fetchOauth = async () => {};
  fetchConfig = async () => {};
  fetchProviderQuotas = async () => {};
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  await act(async () => { root = createRoot(host as unknown as HTMLElement); root.render(<Harness />); });
  respond = async () => Response.json({ activeAccountId: "a", accounts: [row("a", true), row("b", false)] });
  await act(async () => { await pools.fetchAccountSets(["fixture"]); });
});

afterEach(async () => {
  try {
    await dom.unmount(root);
  } finally {
    root = null;
    try {
      clearFixtureRetry("/pause-hook");
    } finally {
      try {
        clearFixtureRetry("/other-server");
      } finally {
        await dom.teardown();
      }
    }
  }
});

test("a newer roster read can overtake a saved pause without a failure notice", async () => {
  const started = Promise.withResolvers<void>();
  const first = Promise.withResolvers<Response>();
  const saved = { activeAccountId: "b", accounts: [row("a", false, true), row("b", true)] };
  const quotaRefreshes: boolean[] = [];
  fetchProviderQuotas = async refresh => { quotaRefreshes.push(refresh === true); };
  respond = async (_url, init) => {
    if (init?.method === "PUT") return Response.json({ ok: true, activeAccountId: "b", activeAccountChanged: true });
    started.resolve();
    return first.promise;
  };
  await act(async () => {
    const pause = pools.pauseAccount("fixture", row("a", true), true);
    await started.promise;
    respond = async () => Response.json(saved);
    await pools.refreshAccountRosters({ provider: "fixture", kind: "oauth" });
    first.resolve(Response.json({ activeAccountId: "a", accounts: [row("a", true), row("b", false)] }));
    await pause;
  });
  expect(pools.accountLoadStates.fixture).toBe("ready");
  expect(pools.accountSets.fixture?.activeAccountId).toBe("b");
  expect(pools.accountSets.fixture?.accounts[0]?.paused).toBe(true);
  expect(notices).toEqual([{ key: "codexAuth.pauseSucceeded", ok: true }]);
  expect(quotaRefreshes).toEqual([true]);

  const resuming = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Response>();
  respond = async (_url, init) => {
    if (init?.method === "PUT") return Response.json({ ok: true, activeAccountId: "a", activeAccountChanged: true });
    resuming.resolve();
    return late.promise;
  };
  let resume!: Promise<void>;
  await act(async () => {
    resume = pools.pauseAccount("fixture", row("a", false, true), false);
    await resuming.promise;
  });
  await act(async () => { root!.render(<Harness apiBase="/other-server" />); });
  await act(async () => {
    late.resolve(new Response(null, { status: 503 }));
    await resume;
  });
  expect(pools.accountSets.fixture).toBeUndefined();
  expect(notices).toEqual([{ key: "codexAuth.pauseSucceeded", ok: true }, { key: "codexAuth.resumeSucceeded", ok: true }]);
  expect(quotaRefreshes).toEqual([true]);
});

test("a failed current roster read still reports the saved pause and the read failure", async () => {
  respond = async (_url, init) => init?.method === "PUT"
    ? Response.json({ ok: true, activeAccountChanged: false }) : new Response(null, { status: 503 });
  await act(async () => { await pools.pauseAccount("fixture", row("b", false), true); });
  expect(pools.accountLoadStates.fixture).toBe("error");
  expect(notices).toEqual([{ key: "codexAuth.pauseSucceeded", ok: true }, { key: "pws.accountsLoadFailed", ok: false }]);
});

test.each(["selection", "pause", "reset", "threshold"] as const)("deletion waits for an in-flight %s mutation", async action => {
  const consent = spyOn(dialogs, "confirmAction").mockResolvedValue(true);
  let settle!: (response: Response) => void;
  let pending!: Promise<unknown>;
  let deletes = 0;
  respond = async (_url, init) => {
    if (init?.method === "PUT") return new Promise(resolve => { settle = resolve; });
    if (init?.method === "DELETE") { deletes++; return Response.json({ ok: true }); }
    return Response.json({ activeAccountId: "a", accounts: [row("a", true), row("b", false)] });
  };
  try {
    await act(async () => {
      if (action === "reset") rememberAffinityResetRetry("/pause-hook", "fixture", { kind: "reset", accountId: "b" });
    });
    await act(async () => {
      pending = action === "selection" ? pools.switchAccount("fixture", row("b", false))
        : action === "pause" ? pools.pauseAccount("fixture", row("b", false), true)
        : action === "reset" ? pools.retryAffinityReset("fixture")
        : pools.setAccountThreshold("fixture", row("b", false), 50);
    });
    await act(async () => { await pools.removeAccount("fixture", row("b", false)); });
    expect(deletes).toBe(0);
  } finally {
    await act(async () => {
      settle(Response.json({ ok: true, provider: "fixture", activeAccountId: "a", activeAccountChanged: false, affinityResetConfirmed: true,
        autoSwitchThresholdOverride: 50, autoSwitchThreshold: 70, effectiveAutoSwitchThreshold: 50 }));
      await pending;
    });
    consent.mockRestore();
  }
});

test("in-flight deletion owns its provider until the committed receipt is retained", async () => {
  const consent = spyOn(dialogs, "confirmAction").mockResolvedValue(true);
  let settle!: (response: Response) => void;
  let started!: () => void;
  const dispatched = new Promise<void>(resolve => { started = resolve; });
  let pending!: Promise<void>;
  const writes: string[] = [];
  await act(async () => { rememberAffinityResetRetry("/pause-hook", "fixture", { kind: "reset", accountId: "b" }); });
  respond = async (_url, init) => {
    if (init?.method === "DELETE") {
      writes.push("DELETE");
      if (writes.filter(value => value === "DELETE").length === 1) { started(); return new Promise(resolve => { settle = resolve; }); }
      return new Response(null, { status: 500 });
    }
    if (init?.method === "PUT") {
      const provider = JSON.parse(String(init.body)).provider;
      writes.push(`PUT:${provider}`);
      return Response.json({ ok: true, provider, activeAccountId: "a", activeAccountChanged: false, affinityResetConfirmed: true });
    }
    return Response.json({ activeAccountId: "a", accounts: [row("a", true)] });
  };
  try {
    await act(async () => { pending = pools.removeAccount("fixture", row("b", false)); await dispatched; });
    await act(async () => {
      await pools.switchAccount("fixture", row("b", false));
      await pools.pauseAccount("fixture", row("b", false), true);
      await pools.retryAffinityReset("fixture");
      expect(await pools.setAccountThreshold("fixture", row("b", false), 50)).toBe(false);
      await pools.removeAccount("fixture", row("b", false));
      await pools.pauseAccount("other-provider", row("b", false), true);
    });
    expect(writes).toEqual(["DELETE", "PUT:other-provider"]);
  } finally {
    await act(async () => {
      settle(Response.json({ code: "affinity_reset_not_persisted", deletionCommitted: true, retryable: true }, { status: 503 }));
      await pending;
    });
    consent.mockRestore();
  }
  expect(pools.pendingAffinityResets.fixture).toEqual({ kind: "reset", accountId: "b" });
  await act(async () => { await pools.retryAffinityReset("fixture"); });
  expect(pools.pendingAffinityResets.fixture).toBeUndefined();
});

test("deletion rechecks ownership after the confirmation dialog settles", async () => {
  let confirm!: (value: boolean) => void;
  const consent = spyOn(dialogs, "confirmAction").mockImplementation(() => new Promise(resolve => { confirm = resolve; }));
  let settle!: (response: Response) => void;
  let deletion!: Promise<void>;
  let pause!: Promise<void>;
  let deletes = 0;
  respond = async (_url, init) => {
    if (init?.method === "PUT") return new Promise(resolve => { settle = resolve; });
    if (init?.method === "DELETE") { deletes++; return Response.json({ ok: true }); }
    return Response.json({ activeAccountId: "a", accounts: [row("a", true), row("b", false)] });
  };
  try {
    await act(async () => { deletion = pools.removeAccount("fixture", row("b", false)); });
    await act(async () => { pause = pools.pauseAccount("fixture", row("b", false), true); });
    await act(async () => { confirm(true); await deletion; });
    expect(deletes).toBe(0);
  } finally {
    await act(async () => { settle(Response.json({ ok: true, activeAccountId: "a", activeAccountChanged: false })); await pause; });
    consent.mockRestore();
  }
});

test("a rejected deletion without a committed receipt preserves the roster and retry", async () => {
  const consent = spyOn(dialogs, "confirmAction").mockResolvedValue(true);
  await act(async () => { rememberAffinityResetRetry("/pause-hook", "fixture", { kind: "active", accountId: "b" }); });
  const requests: string[] = [];
  respond = async (url, init) => {
    requests.push(`${init?.method ?? "GET"} ${url}`);
    return Response.json({ code: "affinity_reset_not_persisted", retryable: true, deletionCommitted: false }, { status: 503 });
  };
  try {
    await act(async () => { await pools.removeAccount("fixture", row("a", true)); });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toStartWith("DELETE ");
    expect(requests[1]).toStartWith("GET ");
    expect(pools.accountLoadStates.fixture).toBe("error");
    expect(pools.accountSets.fixture.accounts.map(account => account.id)).toEqual(["a", "b"]);
    expect(pools.pendingAffinityResets.fixture).toEqual({ kind: "active", accountId: "b" });
    expect(notices).toEqual([{ key: "prov.accountRemoveFail", ok: false }]);
  } finally { consent.mockRestore(); }
});
