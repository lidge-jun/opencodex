import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarnessWithHost } from "./helpers/dom-harness";
import { act, useLayoutEffect, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { replyLabelLocales } from "../../src/combos/reply-label";
import { captureApiTarget, configureApiTargets } from "../src/api";
import { standaloneApiTargets } from "../src/api-targets";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { comboSidecarEnrollmentReconciled, isPublishedComboSaveResponse, reconciledComboFromLive, reconciledDeleteFromLive } from "../src/combo-save-reconcile";
import type { ComboItem } from "../src/combo-workspace-data";
import { ReplyLabelSetting } from "../src/components/route-board/ReplyLabelSetting";
import { loadLocaleCatalog } from "../src/i18n/loader";
import { LanguageProvider } from "../src/i18n/provider";
import { DICTS, LOCALES, useI18n, type Locale } from "../src/i18n/translation-context";
import Combos from "../src/pages/Combos";
import { observeReplyLabels, replyLabelHub, updateReplyLabels, useReplyLabelLanguage } from "../src/reply-label-settings";
import { useRenderTargetCapture } from "../src/use-render-target-capture";

let dom: DomHarnessWithHost;
let testWindow: Window;
let host: HTMLDivElement;
let root: Root | undefined;

const requested: ComboItem = {
  id: "quota",
  revision: "fixture-revision",
  model: "combo/quota",
  alias: null,
  nativeAlias: false,
  displayName: null,
  strategy: "jev",
  stickyLimit: 1,
  defaultEffort: null,
  decisionQuotaSignals: true,
  targets: [{ provider: "openai", model: "gpt-6-astra", clientKey: "fixture" }],
};

beforeEach(() => {
  clearClientResourceStoresForTests();
  dom = installDom({ url: "http://combo-save-reconcile/#models/combos", navigatorLanguage: "en-US", windowGlobals: ["sessionStorage"], saveGlobals: ["fetch"], createHost: true });
  testWindow = dom.window;
  host = dom.host;
});

afterEach(async () => {
  try {
    await dom.unmount(root);
  } finally {
    try {
      root = undefined;
      clearClientResourceStoresForTests();
      configureApiTargets(standaloneApiTargets(""));
    } finally {
      await dom.teardown();
    }
  }
});

async function render(node: ReactNode) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => { (root ??= createRoot(host)).render(<LanguageProvider>{node}</LanguageProvider>); });
}

async function openFirstCombo(page: ReactNode) {
  await render(page);
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>(".combos-workspace-rail-row")!.click(); });
  await flush();
}

function workspaceReply(url: URL): Response {
  if (url.pathname === "/api/config") return Response.json({ providers: {
    openai: { adapter: "openai-responses", baseUrl: "https://openai.example/v1" },
  } });
  if (url.pathname === "/api/models") return Response.json([{ provider: "openai", id: "gpt-6-astra", reasoningEfforts: ["medium"] }]);
  if (url.pathname === "/api/provider-quotas") return Response.json({ reports: [] });
  return new Response(null, { status: 404 });
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 12; index += 1) await new Promise(resolve => setTimeout(resolve, 0));
  });
}

test("published combo response reconciles the quota signal to the live ON state", async () => {
  let liveSignals = false;
  let puts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/combos" && init?.method === "PUT") {
      puts += 1;
      liveSignals = true;
      return Response.json({
        ok: true,
        success: true,
        published: true,
        warning: "config_bookkeeping_failed",
        bookkeepingError: { code: "config_bookkeeping_failed" },
        id: "quota",
        model: "combo/quota",
        combo: { ...requested },
      });
    }
    if (url.pathname === "/api/combos") return Response.json({ combos: [{ ...requested, decisionQuotaSignals: liveSignals }] });
    if (url.pathname === "/api/models") return Response.json([{ provider: "openai", id: "gpt-6-astra", reasoningEfforts: ["medium"], inputModalities: ["text", ...(liveSignals ? ["image"] : [])], inputModalitiesDeclared: ["text"], visionSidecarConsumer: liveSignals }]);
    return workspaceReply(url);
  }) as typeof fetch;

  await openFirstCombo(<Combos apiBase="http://combo-save-reconcile" />);
  await act(async () => { host.querySelector<HTMLElement>("details.cwi-policies > summary")!.click(); });
  const signals = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Send advisory quota levels to JEV"]')!;
  expect(signals.getAttribute("aria-checked")).toBe("false");
  await act(async () => { signals.click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await flush();

  expect(puts).toBe(1);
  expect(signals.getAttribute("aria-checked")).toBe("true");
  expect(host.textContent).toContain("The combo is active.");
});

test("an unknown save remains blocked after the Combos page remounts", async () => {
  let puts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/combos" && init?.method === "PUT") {
      puts += 1;
      return Response.json({ published: true, code: "config_save_state_unknown" }, { status: 409 });
    }
    if (url.pathname === "/api/combos" || url.pathname === "/api/combos/verify") return Response.json({ combos: [{ ...requested, decisionQuotaSignals: false }] });
    return workspaceReply(url);
  }) as typeof fetch;

  const page = <Combos apiBase="http://combo-unknown-remount" />;
  await openFirstCombo(page);
  await act(async () => { host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Send advisory quota levels to JEV"]')!.click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await flush();
  expect(puts).toBe(1);

  await act(async () => { root!.unmount(); });
  root = undefined;
  await openFirstCombo(page);
  expect(host.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled).toBe(true);
  expect(host.querySelector<HTMLButtonElement>("#cwi-edit-create")?.disabled ?? true).toBe(true);
  const verify = host.querySelector<HTMLButtonElement>(".combos-workspace-shell-banner .btn")!;
  await act(async () => { verify.click(); });
  await flush();
  await act(async () => { host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Send advisory quota levels to JEV"]')!.click(); });
  expect(host.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled).toBe(false);
});

test("blocked session storage keeps combo mutations fail closed", async () => {
  const blockedStorage = {
    getItem: () => { throw new Error("storage blocked"); },
    setItem: () => { throw new Error("storage blocked"); },
    removeItem: () => { throw new Error("storage blocked"); },
  };
  Object.defineProperty(testWindow, "sessionStorage", {
    configurable: true,
    get: () => blockedStorage,
  });
  Object.defineProperty(testWindow, "localStorage", { configurable: true, get: () => blockedStorage });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/combos") return Response.json({ combos: [{ ...requested, decisionQuotaSignals: false }] });
    return workspaceReply(url);
  }) as typeof fetch;
  await openFirstCombo(<Combos apiBase="http://combo-storage-blocked" />);
  expect(host.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled).toBe(true);
});

test("storage that reads but cannot write keeps the latch after remount", async () => {
  const blockedStorage = {
    getItem: () => null,
    setItem: () => { throw new Error("storage quota"); },
    removeItem: () => {},
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/combos") return Response.json({ combos: [{ ...requested, decisionQuotaSignals: false }] });
    return workspaceReply(url);
  }) as typeof fetch;
  const page = <Combos apiBase="http://combo-storage-quota" />;
  await openFirstCombo(page);
  await act(async () => { host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Send advisory quota levels to JEV"]')!.click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await flush();
  await act(async () => { root!.unmount(); });
  Object.defineProperty(testWindow, "sessionStorage", { configurable: true, get: () => blockedStorage });
  root = undefined;
  await openFirstCombo(page);
  expect(host.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled).toBe(true);
});

test("an older verified refresh cannot clear a newer unknown save", async () => {
  const authoritative: Array<(response: Response) => void> = [];
  let puts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/combos" && init?.method === "PUT") {
      puts += 1;
      return Response.json({ published: true, code: "config_save_state_unknown" }, { status: 409 });
    }
    if (url.pathname === "/api/combos/verify" && init?.method === "POST") {
      return new Promise<Response>(resolve => { authoritative.push(resolve); });
    }
    if (url.pathname === "/api/combos") return Response.json({ combos: [{ ...requested, decisionQuotaSignals: false }] });
    return workspaceReply(url);
  }) as typeof fetch;
  await openFirstCombo(<Combos apiBase="http://combo-refresh-race" />);
  await act(async () => { host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Send advisory quota levels to JEV"]')!.click(); });
  await act(async () => { host.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await flush();
  const verify = () => host.querySelector<HTMLButtonElement>(".combos-workspace-shell-banner .btn")!;
  await act(async () => { verify().click(); verify().click(); });
  expect(authoritative).toHaveLength(2);
  await act(async () => { authoritative[1]!(Response.json({ combos: [{ ...requested, decisionQuotaSignals: false }] })); });
  await flush();
  const signal = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Send advisory quota levels to JEV"]')!;
  await act(async () => { signal.click(); });
  await flush();
  if (host.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled) {
    await act(async () => { signal.click(); });
    await flush();
  }
  await act(async () => { host.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
  await flush();
  expect(puts).toBe(2);
  await act(async () => { authoritative[0]!(Response.json({ combos: [{ ...requested, decisionQuotaSignals: false }] })); });
  await flush();
  expect(host.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled).toBe(true);
});

test("reconciliation rejects a live row that still has quota signals off", () => {
  expect(isPublishedComboSaveResponse({ published: true, warning: "config_bookkeeping_failed" })).toBe(true);
  expect(reconciledComboFromLive(requested, [{ ...requested, decisionQuotaSignals: false }])).toBeUndefined();
  expect(reconciledComboFromLive(requested, [{ ...requested, decisionQuotaSignals: true }])).toMatchObject({ decisionQuotaSignals: true });
  expect(reconciledComboFromLive(requested, [{
    ...requested,
    targets: [{ provider: "openai", model: "different-model", clientKey: "fixture" }],
  }])).toBeUndefined();
  expect(reconciledComboFromLive(requested, [requested, { ...requested, id: "old-quota", model: "combo/old-quota" }], "old-quota")).toBeUndefined();
  expect(reconciledDeleteFromLive("quota", [{ ...requested, id: "other" }])).toBe(true);
  expect(reconciledDeleteFromLive("quota", [requested])).toBe(false);
  expect(reconciledComboFromLive({
    ...requested,
    decisionModel: " gpt-6-astra ",
    targets: [{ provider: " openai ", model: " gpt-6-astra ", modelProfile: " reasoning  " }],
  }, [{
    ...requested,
    decisionModel: "gpt-6-astra",
    targets: [{ provider: "openai", model: "gpt-6-astra", modelProfile: "reasoning" }],
  }])).toBeDefined();
  const sidecarTarget = [{ provider: "openai", model: "gpt-6-astra" }];
  expect(comboSidecarEnrollmentReconciled(sidecarTarget, [{ provider: "openai", id: "gpt-6-astra", inputModalities: ["text"], inputModalitiesDeclared: ["text"] }])).toBe(false);
  expect(comboSidecarEnrollmentReconciled(sidecarTarget, [{ provider: "openai", id: "gpt-6-astra", inputModalities: ["text", "image"], inputModalitiesDeclared: ["text"], visionSidecarConsumer: true }])).toBe(true);
  expect(comboSidecarEnrollmentReconciled(sidecarTarget, [{ provider: "openai", id: "gpt-6-astra", inputModalities: ["text", "image"], visionSidecarConsumer: true }], new Set(["openai/gpt-6-astra"]))).toBe(true);
  expect(comboSidecarEnrollmentReconciled(sidecarTarget, [{ provider: "openai", id: "gpt-6-astra", inputModalities: ["text", "image"], visionSidecarConsumer: true }])).toBe(false);
  expect(comboSidecarEnrollmentReconciled(sidecarTarget, [])).toBe(false);
});

const RELAY = "/api/machine/hub-relay";
const hubs = { a: "http://hub-a.example", b: "http://hub-b.example" };
function relayTo(hub: keyof typeof hubs, verified = true) {
  const base = standaloneApiTargets(RELAY);
  configureApiTargets({ ...base, connected: true, apiKeyId: "fixture-key", ...(verified && { relayTargetCheck: "expected-target-v1" as const }),
    shared: { ...base.shared, baseUrl: RELAY, serverOrigin: hubs[hub], transport: "relay" } });
}

test("all dashboard locales have a matching label language, switch and state", () => {
  expect([...replyLabelLocales].sort()).toEqual(LOCALES.map(l => l.code).sort());
  for (const { code } of LOCALES) {
    expect(DICTS[code]["replyLabels.title"]).toBeTruthy();
    expect(DICTS[code]["replyLabels.active"]).toContain("{language}");
    expect(DICTS[code]["replyLabels.sync"]).toContain("{language}");
  }
});

test("rapid language choices are serialized per hub and publish only the last confirmed value", async () => {
  const first = Promise.withResolvers<Response>();
  const calls: string[] = [];
  const seen: unknown[] = [];
  const [one, two] = ["http://a.example", "http://b.example"].map(base => captureApiTarget("shared", base)) as [ReturnType<typeof captureApiTarget>, ReturnType<typeof captureApiTarget>];
  const stop = observeReplyLabels((hub, result) => seen.push([hub, result]));
  globalThis.fetch = (async (_url: unknown, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body));
    expect(Object.keys(body)).toEqual(["locale"]);
    calls.push(body.locale);
    return body.locale === "ja" ? first.promise : Response.json({ enabled: true, locale: body.locale });
  }) as typeof fetch;
  try {
    const a = updateReplyLabels(one, { locale: "ja" });
    const b = updateReplyLabels(one, { locale: "zh-TW" });
    await updateReplyLabels(two, { locale: "ko" });
    expect(calls).toEqual(["ja", "ko"]);
    first.resolve(Response.json({ enabled: true, locale: "ja" }));
    await Promise.all([a, b]);
    expect(calls).toEqual(["ja", "ko", "zh-TW"]);
    expect(seen).toEqual([[replyLabelHub(two), { enabled: true, locale: "ko" }], [replyLabelHub(one), { enabled: true, locale: "zh-TW" }]]);
  } finally {
    stop();
  }
});

test("a second browser can see and explicitly change the hub language without toggling the feature", async () => {
  const calls: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push(body);
    if (calls.length === 1) return Response.json({ enabled: true, locale: "zh" });
    if (calls.length === 2) return Response.json({ enabled: true, locale: "en" });
    if (calls.length === 3) return Response.json({ enabled: false, locale: "ja" }, { status: 409 });
    return Response.json({ error: "unavailable" }, { status: 503 });
  }) as typeof fetch;
  await render(<ReplyLabelSetting apiBase="http://hub" />);
  const click = async (selector: string) => {
    await act(async () => { host.querySelector<HTMLButtonElement>(selector)!.click(); });
  };
  expect(calls).toEqual([null]);
  expect(host.textContent).toContain("On · 中文");
  await click("button.btn");
  expect(calls[1]).toEqual({ locale: "en" });
  expect(host.textContent).toContain("On · English");
  await click("button[role=switch]");
  expect(calls[2]).toEqual({ enabled: false, expectedEnabled: true, locale: "en" });
  expect(host.querySelector("[role=switch]")?.getAttribute("aria-checked")).toBe("false");
  expect(calls).toHaveLength(3);
  await click("button[role=switch]");
  expect(host.querySelector("[role=switch]")).toBeNull();
  expect(host.textContent).toContain(DICTS.en["replyLabels.unknown"]);
});

test("a change queued for one hub never reaches the hub that replaced it at the same address", async () => {
  const first = Promise.withResolvers<Response>();
  const calls: unknown[] = [];
  const seen: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls.push([new Headers(init?.headers).get("x-opencodex-expected-target"), JSON.parse(String(init?.body)).locale]);
    return calls.length === 1 ? first.promise : Response.json({ enabled: true, locale: "ko" });
  }) as typeof fetch;
  const stop = observeReplyLabels(hub => seen.push(hub));
  try {
    relayTo("a");
    const target = captureApiTarget("shared", RELAY);
    const queued = [updateReplyLabels(target, { locale: "ja" }), updateReplyLabels(target, { locale: "fr" })];
    await Promise.resolve();
    relayTo("b");
    first.resolve(Response.json({ enabled: true, locale: "ja" }));
    await Promise.all(queued);
    expect(calls).toEqual([[hubs.a, "ja"]]);
    expect(seen).toEqual([]);
    const replacement = captureApiTarget("shared", RELAY);
    await updateReplyLabels(replacement, { locale: "ko" });
    expect(calls).toEqual([[hubs.a, "ja"], [hubs.b, "ko"]]);
    expect(seen).toEqual([replyLabelHub(replacement)]);
  } finally {
    stop();
  }
});

test("a stalled legacy relay check ends at the deadline, sends no change and frees the hub", async () => {
  const deadline = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const asked = Promise.withResolvers<void>();
  const calls: string[] = [];
  const seen: unknown[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(url)}`);
    const signal = init?.signal;
    if (!String(url).endsWith("/api/machine/status") || !signal) {
      signal?.throwIfAborted();
      return Response.json(signal ? { enabled: true, locale: "ko" } : { sharedServerOrigin: hubs.a });
    }
    asked.resolve();
    return new Promise<Response>(resolve => signal.addEventListener("abort", () => resolve(Response.json({ sharedServerOrigin: hubs.a }))));
  }) as typeof fetch;
  const stop = observeReplyLabels((_hub, state) => seen.push(state));
  try {
    relayTo("a", false);
    const target = captureApiTarget("shared", RELAY);
    const queued = [updateReplyLabels(target, { locale: "ja" }), updateReplyLabels(target)];
    await Promise.race([asked.promise, queued[0]]);
    deadline.abort();
    await Promise.all(queued);
    expect(calls).toEqual([`GET ${RELAY}/api/machine/status`, `GET ${RELAY}/api/combo-reply-labels`]);
    expect(seen).toEqual([{ enabled: true, locale: "ko" }]);
  } finally {
    stop();
    timeout.mockRestore();
  }
});

test("a language picked for one hub is not saved to its replacement when the catalog arrives", async () => {
  const calls: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { locale } = JSON.parse(String(init?.body));
    calls.push([new Headers(init?.headers).get("x-opencodex-expected-target"), locale]);
    return Response.json({ enabled: true, locale });
  }) as typeof fetch;
  let select!: (next: Locale) => void;
  function Picker({ hub }: { hub: keyof typeof hubs }) {
    const { locale } = useI18n();
    const pick = useReplyLabelLanguage(useRenderTargetCapture(RELAY, hubs[hub]), true);
    useLayoutEffect(() => { select = pick; });
    return <output>{locale}</output>;
  }
  const settled = async (locale: Locale) => {
    await act(async () => { await loadLocaleCatalog(locale); });
    expect(host.textContent).toBe(locale);
  };
  relayTo("a");
  await render(<Picker hub="a" />);
  await act(async () => { select("vi"); });
  await settled("vi");
  expect(calls).toEqual([[hubs.a, "vi"]]);
  await act(async () => {
    select("tr");
    relayTo("b");
    root!.render(<LanguageProvider><Picker hub="b" /></LanguageProvider>);
  });
  await settled("tr");
  expect(calls).toEqual([[hubs.a, "vi"]]);
  await act(async () => { select("tr"); });
  expect(calls).toEqual([[hubs.a, "vi"], [hubs.b, "tr"]]);
});

test("an idle setting drops the previous hub's state and stays disabled until the new hub answers", async () => {
  const answer = Promise.withResolvers<Response>();
  const calls: (string | null)[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls.push(new Headers(init?.headers).get("x-opencodex-expected-target"));
    return calls.length === 1 ? Response.json({ enabled: true, locale: "zh" }) : answer.promise;
  }) as typeof fetch;
  const control = () => host.querySelector<HTMLButtonElement>("[role=switch]")!;
  relayTo("a");
  await render(<ReplyLabelSetting apiBase={RELAY} targetKey={hubs.a} />);
  expect(host.textContent).toContain("On · 中文");
  expect(control().disabled).toBe(false);
  relayTo("b");
  await render(<ReplyLabelSetting apiBase={RELAY} targetKey={hubs.b} />);
  expect(calls).toEqual([hubs.a, hubs.b]);
  expect(host.textContent).not.toContain("中文");
  expect(control().getAttribute("aria-checked")).toBe("false");
  expect(control().disabled).toBe(true);
  await act(async () => { answer.resolve(Response.json({ enabled: true, locale: "ja" })); });
  expect(host.textContent).toContain("On · 日本語");
  expect(control().disabled).toBe(false);
});

test("a late choice from an earlier visit does not swallow the read that enables the setting", async () => {
  const answer = Promise.withResolvers<Response>();
  let reads = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    expect(init?.method).toBeUndefined();
    reads++;
    return answer.promise;
  }) as typeof fetch;
  relayTo("a");
  const earlier = captureApiTarget("shared", RELAY);
  relayTo("b");
  relayTo("a");
  await render(<ReplyLabelSetting apiBase={RELAY} targetKey={hubs.a} />);
  await act(async () => {
    const late = updateReplyLabels(earlier, { locale: "ja" });
    answer.resolve(Response.json({ enabled: true, locale: "zh" }));
    await late;
  });
  expect(reads).toBe(1);
  expect(host.textContent).toContain("On · 中文");
  expect(host.querySelector<HTMLButtonElement>("[role=switch]")!.disabled).toBe(false);
});
