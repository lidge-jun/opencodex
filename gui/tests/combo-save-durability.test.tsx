import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { clearClientResourceStoresForTests, invalidateClientResource } from "../src/client-resource";
import { LanguageProvider } from "../src/i18n/provider";
import { comboWritesBlocked, comboWritesUnresolved, markComboWritesUnresolved, resolveComboWrites, withComboWrite } from "../src/combo-write-marker";
import Combos from "../src/pages/Combos";

const BASE = "http://combo-save-durability";
const LATCH_KEY = `ocx.combos.unknown.v1:${BASE}`;
const CACHE_KEY = `ocx.combos.workspace.v4:${BASE}`;
const SIGNALS = 'button[role="switch"][aria-label="Send advisory quota levels to JEV"]';
const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let originalFetch: typeof globalThis.fetch;
let windows: Window[] = [];
let root: Root | undefined;
let host: HTMLDivElement;

/** Tabs of one browser share this object. `refuse` is a quota or security error on one write. */
class SharedStorage {
  readonly values = new Map<string, string>();
  refuse: (key: string, value: string) => boolean = () => false;
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) {
    if (this.refuse(key, value)) throw new Error("QuotaExceededError");
    this.values.set(key, value);
  }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
}

type Rows = { signals: boolean };
type Reply = Response | Promise<Response>;
const combo = (signals: boolean) => ({
  id: "quota", revision: `rev-${signals}`, model: "combo/quota", strategy: "jev", decisionQuotaSignals: signals,
  targets: [{ provider: "openai", model: "gpt-6-astra" }],
});
const rows = ({ signals, fence }: Rows & { fence?: string }) => Response.json({ combos: [combo(signals)], writeFence: fence });
const unavailable = () => Response.json({ error: "unavailable" }, { status: 503 });
const savedReply = () => Response.json({ success: true, id: "quota", model: "combo/quota", combo: combo(true) });
const unknownReply = () => Response.json({ published: true, code: "config_save_state_unknown" }, { status: 409 });

let shared: SharedStorage;
let puts: number;
/** Address and query of each combo request. */
let requests: string[];
let remove: () => Reply;
let ordinary: () => Reply;
let authoritative: (signal?: AbortSignal | null) => Reply;
let put: (signal?: AbortSignal | null) => Reply;

function held() {
  let release!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { release = resolve; });
  return { response, release };
}

/** A new window object with empty session storage and no page state: a new tab, or a tab after its session ended. */
function openTab() {
  const tab = new Window({ url: `${BASE}/#models/combos` });
  windows.push(tab);
  Object.defineProperty(tab.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperty(tab, "localStorage", { configurable: true, value: shared });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: tab.document },
    window: { configurable: true, value: tab },
    navigator: { configurable: true, value: tab.navigator },
    localStorage: { configurable: true, value: shared },
    sessionStorage: { configurable: true, value: tab.sessionStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, writable: true, value: true },
  });
}

/** The same tab after a reload: the page state is gone, session storage is not. */
function reloadTab() {
  const kept = sessionStorage;
  openTab();
  Object.defineProperty(window, "sessionStorage", { configurable: true, value: kept });
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: kept });
}

/** Another tab that starts with a copy of the session storage. */
function duplicateTab() {
  const copied = Object.entries(sessionStorage) as [string, string][];
  openTab();
  for (const [key, value] of copied) sessionStorage.setItem(key, value);
}

beforeEach(() => {
  clearClientResourceStoresForTests();
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  originalFetch = globalThis.fetch;
  shared = new SharedStorage();
  puts = 0;
  requests = [];
  remove = () => Response.json({ success: true, id: "quota" });
  ordinary = () => rows({ signals: false });
  authoritative = () => rows({ signals: false });
  put = savedReply;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/combos") requests.push(`${init?.method ?? "GET"} ${url.search}`);
    if (url.pathname === "/api/combos" && init?.method === "DELETE") return remove();
    if (url.pathname === "/api/combos" && init?.method === "PUT") { puts += 1; return put(init.signal); }
    if (url.pathname === "/api/combos") return url.searchParams.has("authoritative") ? authoritative(init?.signal) : ordinary();
    if (url.pathname === "/api/config") return Response.json({ providers: { openai: { adapter: "openai-responses", baseUrl: "https://openai.example/v1" } } });
    if (url.pathname === "/api/models") return Response.json([{ provider: "openai", id: "gpt-6-astra", reasoningEfforts: ["medium"] }]);
    if (url.pathname === "/api/provider-quotas") return Response.json({ reports: [] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  openTab();
});

async function closePage() {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined;
  clearClientResourceStoresForTests();
}

afterEach(async () => {
  await closePage();
  globalThis.fetch = originalFetch;
  for (const tab of windows) tab.close();
  windows = [];
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
});

async function flush() {
  await act(async () => {
    for (let index = 0; index < 12; index += 1) await new Promise(resolve => setTimeout(resolve, 0));
  });
}

async function openPage() {
  host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  root = createRoot(host);
  await act(async () => { root!.render(<LanguageProvider><Combos apiBase={BASE} /></LanguageProvider>); });
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>(".combos-workspace-rail-row")!.click(); });
  await flush();
}

const signalsOn = () => host.querySelector(SIGNALS)!.getAttribute("aria-checked") === "true";
const saveButton = () => host.querySelector<HTMLButtonElement>("#cwi-edit-save")!;
const unresolvedNotice = () => host.querySelector<HTMLButtonElement>(".combos-workspace-shell-banner .btn");
const blocked = () => unresolvedNotice() !== null;
/** The page leaves the field out while the signals are off. */
const cachedSignals = () => JSON.parse(sessionStorage.getItem(CACHE_KEY)!).data.combos[0].decisionQuotaSignals as true | undefined;

async function click(element: HTMLElement) {
  await act(async () => { element.click(); });
  await flush();
}
async function release(request: ReturnType<typeof held>, response: Response) {
  await act(async () => { request.release(response); });
  await flush();
}
/** Another tab changed its marker. */
const otherTabStores = (newValue: string | null) => act(async () => {
  if (newValue === null) shared.removeItem(LATCH_KEY);
  else shared.setItem(LATCH_KEY, newValue);
  window.dispatchEvent(Object.assign(new (window as unknown as { Event: typeof Event }).Event("storage"), { key: LATCH_KEY, newValue }));
});
const toggleSignals = () => click(host.querySelector<HTMLButtonElement>(SIGNALS)!);

test("an ordinary load that overlapped a verified reload cannot publish over it", async () => {
  shared.setItem(LATCH_KEY, "1:earlier");
  await openPage();
  const poll = held();
  ordinary = () => poll.response;
  await act(async () => { invalidateClientResource(CACHE_KEY); });
  authoritative = () => rows({ signals: true });
  await click(unresolvedNotice()!);
  expect(signalsOn()).toBe(true);
  await release(poll, rows({ signals: false }));
  expect(cachedSignals()).toBe(true);
  // A revisit paints the cached rows without another request.
  await closePage();
  await openPage();
  expect(signalsOn()).toBe(true);
});

test("the capability read of a save cannot publish over a verified reload either", async () => {
  await openPage();
  await toggleSignals();
  // This read belongs to the save, so nothing aborts it.
  const capabilities = held();
  ordinary = () => capabilities.response;
  // An answer would drop the cached rows.
  put = () => new Promise<Response>(() => {});
  await click(saveButton());
  await otherTabStores("1:other");
  authoritative = () => rows({ signals: true });
  await click(unresolvedNotice()!);
  expect(cachedSignals()).toBe(true);
  await release(capabilities, rows({ signals: false }));
  expect(puts).toBe(1);
  expect(cachedSignals()).toBe(true);
});

test("an older load cannot lift the block of a newer failed one", async () => {
  await openPage();
  await toggleSignals();
  const capabilities = held();
  ordinary = () => capabilities.response;
  put = () => Response.json({ error: "rejected" }, { status: 400 });
  await click(saveButton());
  ordinary = unavailable;
  await act(async () => { invalidateClientResource(CACHE_KEY); });
  await flush();
  await release(capabilities, rows({ signals: false }));
  expect(puts).toBe(1);
  expect(saveButton().disabled).toBe(true);
  ordinary = () => rows({ signals: false });
  await act(async () => { invalidateClientResource(CACHE_KEY); });
  await flush();
  expect(saveButton().disabled).toBe(false);
});

for (const first of ["ordinary", "verified"]) {
  test(`a known save can be followed by another when its verified reload fails (${first} reload answers first)`, async () => {
    await openPage();
    await toggleSignals();
    const reload = held();
    const verified = held();
    put = () => { ordinary = () => reload.response; return savedReply(); };
    authoritative = () => { ordinary = () => rows({ signals: true }); return verified.response; };
    await click(saveButton());
    const answer = {
      ordinary: () => release(reload, rows({ signals: true })),
      verified: () => release(verified, unavailable()),
    };
    await (first === "ordinary" ? answer.ordinary() : answer.verified());
    await (first === "ordinary" ? answer.verified() : answer.ordinary());
    await toggleSignals();
    expect(saveButton().disabled).toBe(false);
    expect(blocked()).toBe(false);
  });
}

test("the reload after a save shows the saved rows while the verified reload is still open", async () => {
  await openPage();
  const poll = held();
  ordinary = () => poll.response;
  await act(async () => { invalidateClientResource(CACHE_KEY); });
  await toggleSignals();
  // The save reads the capabilities first. That read is newer than the poll and still holds the old rows.
  ordinary = () => rows({ signals: false });
  put = () => { ordinary = () => rows({ signals: true }); return savedReply(); };
  const verified = held();
  authoritative = () => verified.response;
  await click(saveButton());
  expect(signalsOn()).toBe(true);
  expect(cachedSignals()).toBe(true);
  await release(poll, rows({ signals: false }));
  expect(cachedSignals()).toBe(true);
  await release(verified, unavailable());
  expect(signalsOn()).toBe(true);
});

/** The bookkeeping after the write failed, so the page has to confirm it with a read of its own. */
const publishedReply = (signals: boolean) => Response.json({
  success: true, published: true, warning: "config_bookkeeping_failed", id: "quota", model: "combo/quota", combo: combo(signals),
});

test("a save judges itself by its own read when a verified reload overtakes it", async () => {
  await openPage();
  await toggleSignals();
  const confirming = held();
  put = () => { ordinary = () => confirming.response; return publishedReply(true); };
  await click(saveButton());
  // Another tab reports an unknown outcome and changed the row. The user verifies while this save is open.
  await otherTabStores("1:other");
  authoritative = ordinary = () => rows({ signals: false });
  await click(unresolvedNotice()!);
  await release(confirming, rows({ signals: true }));
  expect(puts).toBe(1);
  expect(host.textContent).toContain("The combo is active.");
  expect(cachedSignals()).toBeUndefined();
});

test("a verified reload from before a save cannot publish after it", async () => {
  await openPage();
  await toggleSignals();
  const verified = held();
  authoritative = () => verified.response;
  put = () => { ordinary = () => rows({ signals: true }); return savedReply(); };
  await click(saveButton());
  await toggleSignals();
  // This save meets a row that somebody else changed, so no further reload follows it.
  put = () => { ordinary = () => Response.json({ combos: [{ ...combo(false), description: "changed elsewhere" }] }); return publishedReply(false); };
  await click(saveButton());
  expect(puts).toBe(2);
  expect(cachedSignals()).toBeUndefined();
  const refreshed = held();
  ordinary = () => refreshed.response;
  await release(verified, rows({ signals: true }));
  expect(cachedSignals()).toBeUndefined();
});

test("the reload after a save leaves another tab's open write alone", async () => {
  await openPage();
  await toggleSignals();
  authoritative = () => rows({ signals: true });
  put = () => {
    ordinary = () => rows({ signals: true });
    shared.setItem(LATCH_KEY, "2:other");
    return savedReply();
  };
  await click(saveButton());
  expect(shared.getItem(LATCH_KEY)).toBe("2:other");
  // This tab cannot write over it either.
  await toggleSignals();
  await click(saveButton());
  expect(puts).toBe(1);
  expect(blocked()).toBe(true);
});

test("a tab that waited for another tab's write goes on once that write has a known outcome", async () => {
  await openPage();
  await otherTabStores("2:other");
  await toggleSignals();
  await click(saveButton());
  expect(puts).toBe(0);
  expect(saveButton().disabled).toBe(true);
  await otherTabStores(null);
  await flush();
  expect(blocked()).toBe(false);
  expect(saveButton().disabled).toBe(false);
  await click(saveButton());
  expect(puts).toBe(1);
});

test("a tab that opened during another tab's write goes on once that write has a known outcome", async () => {
  shared.setItem(LATCH_KEY, "2:other");
  await openPage();
  expect(blocked()).toBe(true);
  await otherTabStores(null);
  expect(blocked()).toBe(false);
});

test("a tab stays blocked by another tab's unknown outcome until that tab verified it", async () => {
  shared.setItem(LATCH_KEY, "2:other");
  await openPage();
  await otherTabStores("1:other");
  expect(blocked()).toBe(true);
  ordinary = () => rows({ signals: true });
  await otherTabStores(null);
  await flush();
  expect(blocked()).toBe(false);
  // The rows from before the other write are not good enough to go on with.
  expect(signalsOn()).toBe(true);
});

test("a verified reload does not end another tab's write that is still open", async () => {
  const open = `2:${Date.now()}:other`;
  shared.setItem(LATCH_KEY, open);
  await openPage();
  await click(unresolvedNotice()!);
  expect([blocked(), shared.getItem(LATCH_KEY)]).toEqual([true, open]);
  await otherTabStores(null);
  expect(blocked()).toBe(false);
  // A tab that closed during its write never takes the marker away.
  await closePage();
  openTab();
  shared.setItem(LATCH_KEY, `2:${Date.now() - 61_000}:closed`);
  await openPage();
  await click(unresolvedNotice()!);
  expect([blocked(), shared.getItem(LATCH_KEY)]).toEqual([false, null]);
});

for (const [name, next] of [["reloaded", reloadTab], ["duplicated", duplicateTab]] as const) {
  test(`a page ${name} during its save does not end that save either`, async () => {
    await openPage();
    await toggleSignals();
    put = () => new Promise<Response>(() => {});
    await click(saveButton());
    const open = shared.getItem(LATCH_KEY);
    await closePage();
    next();
    await openPage();
    // The request may still reach the proxy, whichever page sent it.
    await click(unresolvedNotice()!);
    expect([blocked(), shared.getItem(LATCH_KEY)]).toEqual([true, open]);
    shared.values.set(LATCH_KEY, open!.replace(/^2:\d+/, "2:" + (Date.now() - 61_000)));
    await closePage();
    openTab();
    await openPage();
    await click(unresolvedNotice()!);
    expect([blocked(), shared.getItem(LATCH_KEY)]).toEqual([false, null]);
  });
}

test("a save without an answer is given up before another page may clear its marker", async () => {
  await openPage();
  await toggleSignals();
  const original = AbortSignal.timeout;
  const deadline = new AbortController();
  const limits: number[] = [];
  AbortSignal.timeout = ms => { limits.push(ms); return deadline.signal; };
  try {
    put = signal => new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
    await click(saveButton());
    expect(blocked()).toBe(false);
    await act(async () => { deadline.abort(new Error("deadline")); });
    await flush();
  } finally {
    AbortSignal.timeout = original;
  }
  expect(limits.some(ms => ms < 60_000)).toBe(true);
  expect([blocked(), shared.getItem(LATCH_KEY)?.slice(0, 2)]).toEqual([true, "1:"]);
});

test("an unknown outcome beside another open write of the same page keeps that write open for other tabs", async () => {
  const answers = [held(), held()];
  const refused = () => { throw new Error("refused"); };
  const first = withComboWrite(LATCH_KEY, async () => { await answers[0]!.response; markComboWritesUnresolved(LATCH_KEY); }, refused);
  const second = withComboWrite(LATCH_KEY, () => answers[1]!.response, refused);
  answers[0]!.release(savedReply());
  await first;
  const writer = window;
  const otherTab = () => { openTab(); return [comboWritesUnresolved(LATCH_KEY), resolveComboWrites(LATCH_KEY)]; };
  expect(otherTab()).toEqual([true, false]);
  Object.defineProperty(globalThis, "window", { configurable: true, value: writer });
  answers[1]!.release(savedReply());
  await second;
  expect(shared.getItem(LATCH_KEY)?.slice(0, 2)).toBe("1:");
  expect(otherTab()).toEqual([true, true]);
});

const opened = () => { openTab(); return comboWritesUnresolved(LATCH_KEY); };

test("a settled write stays blocked while the marker of another open write cannot be stored again", async () => {
  const answers = [held(), held()];
  const refused = () => { throw new Error("refused"); };
  const first = withComboWrite(LATCH_KEY, async () => { await answers[0]!.response; markComboWritesUnresolved(LATCH_KEY); }, refused);
  const second = withComboWrite(LATCH_KEY, () => answers[1]!.response, refused);
  answers[0]!.release(savedReply());
  await first;
  shared.refuse = key => key === LATCH_KEY;
  expect(resolveComboWrites(LATCH_KEY)).toBe(false);
  expect([comboWritesBlocked(LATCH_KEY), shared.getItem(LATCH_KEY)?.slice(0, 2)]).toEqual([true, "2:"]);
  shared.refuse = () => false;
  expect(resolveComboWrites(LATCH_KEY)).toBe(true);
  const writer = window;
  expect(opened()).toBe(true);
  Object.defineProperty(globalThis, "window", { configurable: true, value: writer });
  answers[1]!.release(savedReply());
  await second;
  expect(shared.getItem(LATCH_KEY)).toBeNull();
});

test("the end of another tab's write does not release this one while its own open write cannot be recorded", async () => {
  const answer = held();
  const refused = () => {};
  const open = withComboWrite(LATCH_KEY, () => answer.response, refused);
  shared.setItem(LATCH_KEY, "2:other");
  expect(comboWritesUnresolved(LATCH_KEY)).toBe(true);
  shared.removeItem(LATCH_KEY);
  shared.refuse = key => key === LATCH_KEY;
  expect(comboWritesUnresolved(LATCH_KEY)).toBe(true);
  shared.refuse = () => false;
  expect(comboWritesBlocked(LATCH_KEY)).toBe(true);
  expect(resolveComboWrites(LATCH_KEY)).toBe(true);
  expect(opened()).toBe(true);
  answer.release(savedReply());
  await open;
});

test("an older ordinary load cannot publish over a newer one", async () => {
  await openPage();
  await toggleSignals();
  const capabilities = held();
  ordinary = () => capabilities.response;
  // An answer would drop the cached rows.
  put = () => new Promise<Response>(() => {});
  await click(saveButton());
  ordinary = () => rows({ signals: true });
  await act(async () => { invalidateClientResource(CACHE_KEY); });
  await flush();
  await release(capabilities, rows({ signals: false }));
  expect(cachedSignals()).toBe(true);
});

test("a verified reload of a closed page cannot publish over the page that was opened after it", async () => {
  shared.setItem(LATCH_KEY, "1:earlier");
  await openPage();
  const verified = held();
  authoritative = () => verified.response;
  await click(unresolvedNotice()!);
  await closePage();
  ordinary = () => rows({ signals: true });
  sessionStorage.removeItem(CACHE_KEY);
  await openPage();
  expect(signalsOn()).toBe(true);
  await release(verified, rows({ signals: false }));
  expect([signalsOn(), cachedSignals()]).toEqual([true, true]);
  authoritative = () => rows({ signals: true });
  await click(unresolvedNotice()!);
  expect([blocked(), signalsOn()]).toEqual([false, true]);
});

test("a verified reload cannot publish over an ordinary load that started later, and reads again", async () => {
  shared.setItem(LATCH_KEY, "1:earlier");
  await openPage();
  const verified = held();
  authoritative = () => { authoritative = () => rows({ signals: true }); return verified.response; };
  await click(unresolvedNotice()!);
  ordinary = () => rows({ signals: true });
  await act(async () => { invalidateClientResource(CACHE_KEY); });
  await flush();
  expect(signalsOn()).toBe(true);
  await release(verified, rows({ signals: false }));
  expect([blocked(), signalsOn(), cachedSignals()]).toEqual([false, true, true]);
});

test("the capability read of a closed page cannot make old rows look fresh", async () => {
  await openPage();
  await toggleSignals();
  const capabilities = held();
  ordinary = () => capabilities.response;
  put = () => Response.json({ error: "rejected" }, { status: 400 });
  await click(saveButton());
  await closePage();
  sessionStorage.removeItem(CACHE_KEY);
  await release(capabilities, rows({ signals: false }));
  ordinary = () => rows({ signals: true });
  await openPage();
  expect(signalsOn()).toBe(true);
});

test("a page that closes before the reload after its save leaves no old rows for the next one", async () => {
  await openPage();
  await toggleSignals();
  put = () => { ordinary = authoritative = () => new Promise<Response>(() => {}); return savedReply(); };
  await click(saveButton());
  expect(puts).toBe(1);
  await closePage();
  ordinary = () => rows({ signals: true });
  await openPage();
  expect(signalsOn()).toBe(true);
});

test("a verified reload without an answer is given up and can be repeated", async () => {
  shared.setItem(LATCH_KEY, "1:earlier");
  await openPage();
  const original = AbortSignal.timeout;
  const deadline = new AbortController();
  AbortSignal.timeout = () => deadline.signal;
  let given: AbortSignal | null | undefined;
  authoritative = signal => { given = signal; return new Promise<Response>(() => {}); };
  try {
    await click(unresolvedNotice()!);
    await act(async () => { deadline.abort(new Error("deadline")); });
    await flush();
  } finally {
    AbortSignal.timeout = original;
  }
  expect([given?.aborted, blocked()]).toEqual([true, true]);
  authoritative = () => rows({ signals: true });
  await click(unresolvedNotice()!);
  expect([blocked(), signalsOn()]).toEqual([false, true]);
});

test("a write carries the fence of the shown rows, and only the reload of a blocked page replaces it", async () => {
  ordinary = () => rows({ signals: false, fence: "f 1" });
  authoritative = () => rows({ signals: true, fence: "f 1" });
  await openPage();
  await toggleSignals();
  put = () => { ordinary = () => rows({ signals: true, fence: "f 1" }); return savedReply(); };
  await click(saveButton());
  expect(requests).toContain("PUT ?fence=f%201");
  expect(requests).toContain("GET ?authoritative=disk");
  expect(requests).not.toContain("GET ?authoritative=disk&fence=replace");
  await toggleSignals();
  put = unknownReply;
  await click(saveButton());
  expect(blocked()).toBe(true);
  authoritative = () => rows({ signals: true, fence: "f2" });
  ordinary = authoritative;
  await click(unresolvedNotice()!);
  expect(requests).toContain("GET ?authoritative=disk&fence=replace");
  expect(blocked()).toBe(false);
  put = savedReply;
  // The draft of the unknown save still differs from the rows.
  await click(saveButton());
  expect(requests).toContain("PUT ?fence=f2");
});

test("a write that the proxy refused as expired is known to have failed and loads the current rows", async () => {
  ordinary = () => rows({ signals: false, fence: "f1" });
  await openPage();
  await toggleSignals();
  put = () => {
    ordinary = () => rows({ signals: true, fence: "f2" });
    return Response.json({ error: "expired", code: "combo_write_expired" }, { status: 409 });
  };
  await click(saveButton());
  expect(host.textContent).toContain("Nothing was changed");
  expect([blocked(), cachedSignals(), shared.getItem(LATCH_KEY)]).toEqual([false, true, null]);
  await toggleSignals();
  put = savedReply;
  await click(saveButton());
  expect(requests).toContain("PUT ?fence=f2");
});

const removeButtons = () => [...host.querySelectorAll<HTMLButtonElement>("button")].filter(button => button.textContent?.trim() === "Remove");

test("an unclear removal is confirmed only by a reload that also ends the request", async () => {
  ordinary = authoritative = () => rows({ signals: false, fence: "f1" });
  await openPage();
  await click(removeButtons()[0]!);
  remove = () => {
    // The request may still be on its way, and somebody else removed the combo.
    ordinary = authoritative = () => Response.json({ combos: [], writeFence: "f2" });
    return Promise.reject(new TypeError("connection lost"));
  };
  const before = requests.length;
  await click(removeButtons().at(-1)!);
  const sent = requests.slice(before);
  expect(sent[0]).toBe("DELETE ?id=quota&ifRevision=rev-false&fence=f1");
  expect(sent[1]).toBe("GET ?authoritative=disk&fence=replace");
  expect([blocked(), shared.getItem(LATCH_KEY)]).toEqual([false, null]);
});

test("a removal names the revision that was shown when its confirmation opened", async () => {
  ordinary = () => rows({ signals: false, fence: "f1" });
  await openPage();
  await click(removeButtons()[0]!);
  ordinary = () => rows({ signals: true, fence: "f2" });
  await act(async () => { invalidateClientResource(CACHE_KEY); });
  await flush();
  remove = () => Response.json({ error: "combo revision conflict", code: "combo_revision_conflict" }, { status: 409 });
  await click(removeButtons().at(-1)!);
  expect(requests).toContain("DELETE ?id=quota&ifRevision=rev-false&fence=f2");
  expect(host.textContent).toContain("Nothing was changed");
  expect(blocked()).toBe(false);
});

test("rows cached by a version without the fence are not used", async () => {
  sessionStorage.setItem(CACHE_KEY.replace(".v4:", ".v3:"), JSON.stringify({ __ocxCachedAt: Date.now(), data: { combos: [combo(false)], combosPayloadValid: true, providers: [], models: [], cataloguedComboIds: [] } }));
  ordinary = () => new Promise<Response>(() => {});
  host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  root = createRoot(host);
  await act(async () => { root!.render(<LanguageProvider><Combos apiBase={BASE} /></LanguageProvider>); });
  await flush();
  expect(host.querySelector(".combos-workspace-rail-row")).toBeNull();
});

test("another proxy address starts with its own unresolved writes", async () => {
  shared.setItem(LATCH_KEY, "1:earlier");
  await openPage();
  expect(blocked()).toBe(true);
  const show = (base: string) => act(async () => { root!.render(<LanguageProvider><Combos apiBase={base} /></LanguageProvider>); });
  await show("http://other-proxy");
  await flush();
  expect(blocked()).toBe(false);
  await show(BASE);
  await flush();
  expect(blocked()).toBe(true);
});

test("a verified reload that newer loads keep overtaking stops and stays blocked", async () => {
  shared.setItem(LATCH_KEY, "1:earlier");
  await openPage();
  let reads = 0;
  authoritative = async () => {
    reads += 1;
    if (reads > 20) return rows({ signals: false });
    invalidateClientResource(CACHE_KEY);
    for (let index = 0; index < 5; index += 1) await new Promise(resolve => setTimeout(resolve, 0));
    return rows({ signals: false });
  };
  await click(unresolvedNotice()!);
  for (let index = 0; index < 20; index += 1) await flush();
  expect([reads, blocked()]).toEqual([3, true]);
});

test("a save that ends after its page closed refreshes the page that was opened meanwhile", async () => {
  await openPage();
  await toggleSignals();
  const answer = held();
  put = () => answer.response;
  await click(saveButton());
  await closePage();
  await openPage();
  // This read belongs to the open page and started before the save ended.
  const older = held();
  ordinary = () => older.response;
  await act(async () => { invalidateClientResource(CACHE_KEY); });
  ordinary = authoritative = () => rows({ signals: true });
  await release(answer, savedReply());
  await release(older, rows({ signals: false }));
  expect([signalsOn(), cachedSignals(), blocked()]).toEqual([true, true, false]);
});

test("a known save beside another tab's unknown one leaves nothing in this tab", async () => {
  await openPage();
  await toggleSignals();
  const answer = held();
  put = () => answer.response;
  authoritative = unavailable;
  await click(saveButton());
  await otherTabStores("1:other");
  await release(answer, savedReply());
  await otherTabStores(null);
  await closePage();
  reloadTab();
  await openPage();
  expect(blocked()).toBe(false);
});

test("another tab's verified reload does not settle an unknown outcome of this one", async () => {
  await openPage();
  await toggleSignals();
  put = unknownReply;
  await click(saveButton());
  await otherTabStores("1:other");
  await otherTabStores(null);
  expect(blocked()).toBe(true);
  // Not even for a page that opens later in this tab.
  await closePage();
  await openPage();
  expect(blocked()).toBe(true);
});

test("a published save that no live read confirmed blocks further writes until a verified reload", async () => {
  await openPage();
  await toggleSignals();
  put = () => { ordinary = unavailable; authoritative = () => { ordinary = () => rows({ signals: true }); return unavailable(); }; return publishedReply(true); };
  await click(saveButton());
  expect(puts).toBe(1);
  await toggleSignals();
  expect([blocked(), saveButton().disabled]).toEqual([true, true]);
  authoritative = () => rows({ signals: true });
  await click(unresolvedNotice()!);
  expect([blocked(), saveButton().disabled]).toEqual([false, false]);
});

test("an ordinary load that a write overtook reads the rows again", async () => {
  await openPage();
  await toggleSignals();
  const poll = held();
  put = () => {
    ordinary = () => poll.response;
    invalidateClientResource(CACHE_KEY);
    ordinary = () => rows({ signals: true });
    return unknownReply();
  };
  await click(saveButton());
  await release(poll, rows({ signals: false }));
  expect(cachedSignals()).toBe(true);
  expect(blocked()).toBe(true);
});

test("an unknown save stays open for a new tab when the shared latch write fails", async () => {
  await openPage();
  await toggleSignals();
  put = unknownReply;
  shared.refuse = (key, value) => key === LATCH_KEY && value.startsWith("1:");
  await click(saveButton());
  expect(puts).toBe(1);
  expect(blocked()).toBe(true);
  await closePage();
  openTab();
  await openPage();
  await toggleSignals();
  expect(blocked()).toBe(true);
  expect(saveButton().disabled).toBe(true);
  // Only a verified reload settles it. The marker still reads as an open write, so its time has to pass.
  shared.values.set(LATCH_KEY, "2:" + (Date.now() - 61_000) + ":closed");
  await click(unresolvedNotice()!);
  expect(blocked()).toBe(false);
  expect(saveButton().disabled).toBe(false);
  expect(shared.getItem(LATCH_KEY)).toBeNull();
});

test("a save is not sent when nothing durable can record it", async () => {
  await openPage();
  await toggleSignals();
  shared.refuse = key => key === LATCH_KEY;
  await click(saveButton());
  expect(puts).toBe(0);
  expect(saveButton().disabled).toBe(true);
  expect(blocked()).toBe(true);
  const add = () => [...host.querySelectorAll<HTMLButtonElement>("button")].filter(button => /Add combo|Create JEV Auto/.test(button.textContent ?? ""));
  expect(add().map(button => button.disabled)).toEqual([true, true]);
  shared.refuse = () => false;
  await click(unresolvedNotice()!);
  expect(add().map(button => button.disabled)).toEqual([false, false]);
});

test("a tab that closes during a save leaves the outcome open for the next one", async () => {
  await openPage();
  await toggleSignals();
  put = () => new Promise<Response>(() => {});
  await click(saveButton());
  expect(puts).toBe(1);
  await closePage();
  openTab();
  await openPage();
  await toggleSignals();
  expect(saveButton().disabled).toBe(true);
});

test("a save with a known outcome leaves nothing behind", async () => {
  await openPage();
  await toggleSignals();
  put = () => { ordinary = authoritative = () => rows({ signals: true }); return savedReply(); };
  await click(saveButton());
  expect(puts).toBe(1);
  expect(shared.getItem(LATCH_KEY)).toBeNull();
  put = () => Response.json({ error: "rejected" }, { status: 400 });
  await toggleSignals();
  await click(saveButton());
  expect(puts).toBe(2);
  expect(shared.getItem(LATCH_KEY)).toBeNull();
  expect(blocked()).toBe(false);
});
